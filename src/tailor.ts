import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { projectPath } from "./config.ts";
import { Store } from "./store.ts";
import { buildFetcher } from "./fetchers/index.ts";
import { loadConfig } from "./config.ts";
import { log } from "./logger.ts";
import type {
  JobPosting,
  JobRow,
  SourceConfig,
  TailorConfig,
} from "./types.ts";

/** Reconstruct a JobPosting from a stored row (jobId is the id minus its source prefix). */
function rowToPosting(row: JobRow): JobPosting {
  const jobId = row.id.startsWith(`${row.source}:`)
    ? row.id.slice(row.source.length + 1)
    : row.id;
  return {
    source: row.source,
    company: row.company,
    jobId,
    title: row.title,
    location: row.location ?? "",
    url: row.url,
    detectedAt: row.first_seen,
    postedAt: row.posted_at ?? undefined,
    sourceUrl: row.url,
  };
}

type Resume = Record<string, unknown> & {
  experience?: Array<{ company?: string }>;
  education?: { institution?: string };
};

// Real JSON→PDF CLI: `resume-to-pdf <input.json> -o <output.pdf>`.
// Override with RESUME_PDF_CLI (e.g. to fall back to ./bin/resume-pdf.mjs).
const PDF_CLI = process.env.RESUME_PDF_CLI ?? "resume-to-pdf";

/** Resolve config.tailor.baseResume (absolute, ~/..., or project-relative). */
function baseResumePath(cfg: TailorConfig): string {
  const p = cfg.baseResume;
  if (!p) return projectPath("resumes", "base.json");
  if (p === "~" || p.startsWith("~/")) return homedir() + p.slice(1);
  return isAbsolute(p) ? p : projectPath(p);
}

function readBaseResume(cfg: TailorConfig): Resume {
  const path = baseResumePath(cfg);
  log.info(`Base resume: ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as Resume;
}

function buildPrompt(base: Resume, job: JobRow, description: string): string {
  return `You are tailoring a resume to a specific job. You will be given a BASE
resume as JSON and a JOB description. Produce a tailored resume.

HARD RULES — these are absolute:
- Output ONLY a single valid JSON object. No prose, no markdown, no code fences.
- Use the EXACT SAME JSON schema/shape as the base resume (same keys, same nesting).
- Use ONLY facts present in the base resume. Do NOT invent or alter any employer,
  job title, date, school, metric, or skill. Every company, role, and date in your
  output MUST already exist in the base resume.
- You MAY: reorder experience/projects/skills to surface what's most relevant to the
  job; rewrite the "summary" text and achievement bullets to mirror the job's language
  and emphasis; drop or de-emphasize clearly irrelevant projects.
- You may NOT add new experience entries, new employers, or new factual claims.
- Every number in your output (metrics, percentages, counts, latencies, years) MUST
  appear verbatim in the base resume. Never round, inflate, or derive new numbers.
- The result must fit on ONE printed page, so do not make it longer than the base:
  when you add emphasis somewhere, cut something less relevant elsewhere.

JOB:
Company: ${job.company}
Title: ${job.title}
Location: ${job.location}
Description:
${description.slice(0, 6000)}

BASE RESUME (JSON):
${JSON.stringify(base)}

Return the tailored resume JSON now.`;
}

/** Run `claude -p`, feeding the prompt on stdin, return the model's text result. */
function runClaude(prompt: string, model: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["-p", "--output-format", "json", "--model", model];
    const child = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${err}`));
      try {
        const envelope = JSON.parse(out) as {
          result?: string;
          is_error?: boolean;
        };
        if (envelope.is_error || typeof envelope.result !== "string") {
          return reject(
            new Error(
              `claude returned an error envelope: ${out.slice(0, 300)}`,
            ),
          );
        }
        resolve(envelope.result);
      } catch {
        // Fallback: maybe plain text output.
        resolve(out);
      }
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function extractJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1)
    throw new Error("no JSON object found in model output");
  return JSON.parse(trimmed.slice(start, end + 1));
}

/** Reject fabricated content: companies/school must be a subset of the base. */
function validateSubset(base: Resume, tailored: Resume): string[] {
  const problems: string[] = [];
  for (const k of [
    "personal",
    "summary",
    "skills",
    "experience",
    "education",
  ]) {
    if (!(k in tailored)) problems.push(`missing top-level "${k}"`);
  }
  const baseCompanies = new Set(
    (base.experience ?? []).map((e) => (e.company ?? "").toLowerCase()),
  );
  for (const e of tailored.experience ?? []) {
    const c = (e.company ?? "").toLowerCase();
    if (c && !baseCompanies.has(c))
      problems.push(`fabricated employer: "${e.company}"`);
  }
  if ((tailored.experience ?? []).length > (base.experience ?? []).length) {
    problems.push("more experience entries than the base resume");
  }
  const baseSchool = (base.education?.institution ?? "").toLowerCase();
  const tSchool = (tailored.education?.institution ?? "").toLowerCase();
  if (tSchool && baseSchool && tSchool !== baseSchool) {
    problems.push(
      `altered education institution: "${tailored.education?.institution}"`,
    );
  }
  return problems;
}

/** Every string value in a JSON tree, depth-first. */
function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (v && typeof v === "object")
    for (const x of Object.values(v)) stringsIn(x, out);
  return out;
}

/** Numeric tokens ("70", "7.3", "1,000" → "1000") found in a JSON tree. */
function numbersIn(v: unknown): Set<string> {
  const nums = new Set<string>();
  for (const s of stringsIn(v))
    for (const m of s.matchAll(/\d+(?:[.,]\d+)*/g))
      nums.add(m[0].replace(/,/g, ""));
  return nums;
}

/** Reject any number the model introduced that isn't in the base resume. */
export function validateNumbers(base: Resume, tailored: Resume): string[] {
  const baseNums = numbersIn(base);
  return [...numbersIn(tailored)]
    .filter((n) => !baseNums.has(n))
    .map((n) => `number not in base resume: "${n}"`);
}

/** Page count of a PDF (counts /Type /Page objects, not /Pages). */
export function countPdfPages(pdfPath: string): number {
  const bytes = readFileSync(pdfPath).toString("latin1");
  return (bytes.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

function renderPdf(jsonPath: string, pdfPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // A .mjs/.js override is run via node; a PATH command is run directly.
    const isScript = /\.[mc]?js$/.test(PDF_CLI);
    const cmd = isScript ? "node" : PDF_CLI;
    const args = isScript
      ? [PDF_CLI, jsonPath, "-o", pdfPath]
      : [jsonPath, "-o", pdfPath];
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${PDF_CLI} exited ${code}`)),
    );
  });
}

export async function tailor(idOrUrl: string): Promise<void> {
  const store = new Store();
  const job = store.findJob(idOrUrl);
  if (!job) {
    store.close();
    log.error(
      `No stored job for "${idOrUrl}". Run \`job-cron list\` to see ids.`,
    );
    process.exitCode = 1;
    return;
  }
  store.markLookedAt(job.id); // engaging with a job exempts it from purge
  store.close();
  log.info(`Tailoring for ${job.company} — ${job.title}`);

  // Lazily fetch the full job description from the originating source.
  let description = "";
  try {
    const cfg = loadConfig().sources.find((s) => sourceKey(s) === job.source);
    if (cfg)
      description = await buildFetcher(cfg).fetchDescription(rowToPosting(job));
  } catch (err) {
    log.warn(
      `Could not fetch job description (continuing with title only):`,
      err,
    );
  }

  const cfg: TailorConfig = loadConfig().tailor ?? {};
  const model = cfg.model ?? "sonnet";
  const maxPages = cfg.maxPages ?? 1;
  const maxAttempts = Math.max(1, cfg.maxAttempts ?? 3);
  const base = readBaseResume(cfg);
  const slug = `${job.company}-${job.id}`.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const outDir = projectPath("resumes", "out");
  mkdirSync(outDir, { recursive: true });
  const jsonPath = `${outDir}/${slug}.json`;
  const pdfPath = `${outDir}/${slug}.pdf`;

  // Tailor → validate facts → render → check page count; feed problems back and
  // retry. If every attempt fails, ship the base resume instead.
  const basePrompt = buildPrompt(base, job, description);
  let feedback = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    log.info(`Tailoring attempt ${attempt}/${maxAttempts} (model: ${model})`);
    let tailored: Resume;
    try {
      const prompt = feedback
        ? `${basePrompt}\n\nYOUR PREVIOUS ATTEMPT WAS REJECTED:\n${feedback}\nFix these and return the corrected JSON.`
        : basePrompt;
      tailored = extractJson(await runClaude(prompt, model)) as Resume;
    } catch (err) {
      log.warn("Tailoring call failed:", err);
      continue;
    }

    const problems = [
      ...validateSubset(base, tailored),
      ...validateNumbers(base, tailored),
    ];
    if (problems.length) {
      log.warn(`Validation failed:\n - ${problems.join("\n - ")}`);
      feedback = problems.map((p) => `- ${p}`).join("\n");
      continue;
    }

    writeFileSync(jsonPath, JSON.stringify(tailored, null, 2));
    await renderPdf(jsonPath, pdfPath);
    const pages = countPdfPages(pdfPath);
    if (pages > maxPages) {
      log.warn(`Rendered to ${pages} pages (max ${maxPages})`);
      feedback = `- The PDF rendered to ${pages} pages; it must fit on ${maxPages}. Shorten it: drop the least relevant bullets or projects and tighten wording. Do not shrink anything by removing facts the job cares about.`;
      continue;
    }

    log.info(`Tailored resume validated ✓ (${pages} page${pages === 1 ? "" : "s"})`);
    log.info(`Done → ${pdfPath}`);
    return;
  }

  log.warn(`All ${maxAttempts} attempts failed; falling back to the base resume.`);
  writeFileSync(jsonPath, JSON.stringify(base, null, 2));
  await renderPdf(jsonPath, pdfPath);
  log.info(`Done → ${pdfPath}`);
}

function sourceKey(s: SourceConfig): string {
  return s.provider === "custom"
    ? `custom:${s.customKey}`
    : `${s.provider}:${s.board}`;
}
