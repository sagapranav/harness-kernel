// Checks that the documentation still describes the code. Run by
// `npm run check` (after the build) and by `npm run docs:check`.
//
// It fails, naming the file and line, when:
//   1. a relative link or `#anchor` in a Markdown file does not resolve;
//   2. docs/API.md and the package's exports disagree (a missing subpath, a
//      missing or extra name, a wrong kind, an over-long description), or
//      the root re-exports only part of a subpath;
//   3. docs/EVENTS.md and EVENT_TYPES disagree;
//   4. a field of AgentLoopOptions is missing from the options table of
//      docs/LOOP.md, or the table names a field that does not exist;
//   5. a `ts` block does not typecheck as a file against the built library,
//      or a fragment's first line is not `// Fragment: assumes ...`, or a
//      fragment is not syntactically valid TypeScript;
//   6. a guide uses a banned word or history phrasing, or an em dash;
//   7. two headings of one file are the same (CHANGELOG.md repeats "Added"
//      under each version and is exempt);
//   8. the install line or the status line in README.md does not name the
//      package.json version;
//   9. docs/internals/CRASH-CASES.md puts in double quotes something that
//      is not the name of a test in `test/`. In that file a double-quoted
//      phrase outside code is always a test name, written exactly;
//  10. a table marked `<!-- fields: TypeName -->` does not name every field
//      of that exported type, or a type in FIELD_TABLES has no such table.
//
// `node scripts/check-docs.mjs --api-skeleton` prints the tables of
// docs/API.md as the exports require them, with the descriptions the file
// has now, as a starting point after adding an export.
//
// Dependencies: Node built-ins and the TypeScript the repository already
// uses. It reads `dist/src/*.d.ts`, so build first.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (path) => relative(root, path);
const read = (path) => readFileSync(join(root, path), "utf8");

const PACKAGE = JSON.parse(read("package.json"));
const API_DOC = "docs/API.md";
const EVENTS_DOC = "docs/EVENTS.md";
const LOOP_DOC = "docs/LOOP.md";
const CRASH_DOC = "docs/internals/CRASH-CASES.md";
const TEST_DIR = "test";
const SNIPPET_DIR = join(root, "dist", "docs-snippets");
const MAX_API_DESCRIPTION = 110;
/** The types whose fields a guide lists in full, in a marked table. */
const FIELD_TABLES = [
  "ModelRequest",
  "ContextProjection",
  "ModelStreamEvent",
  "ActionStateInspection",
  "ToolCallFacts",
  "ToolCallDecision",
  "ToolCallAuthorizationRequest",
  "ToolCallStart",
  "ToolCallCompletion",
  "ToolCallInvocation",
  "ToolCallResult",
];

// History phrasing and retired vocabulary. Guides describe the present;
// CHANGELOG.md holds the history and is not checked for these.
const BANNED = [
  { pattern: /—/u, name: "an em dash" },
  { pattern: /\bnow also\b/iu, name: '"now also"' },
  { pattern: /\bas before\b/iu, name: '"as before"' },
  { pattern: /\bunchanged from\b/iu, name: '"unchanged from"' },
  { pattern: /\bcold (projection|view)s?\b/iu, name: '"cold projection"' },
  { pattern: /\bsemantic (plane|history)\b/iu, name: '"semantic plane"' },
  { pattern: /\braw history\b/iu, name: '"raw history"' },
];
const HISTORY_EXEMPT = new Set(["CHANGELOG.md"]);

const failures = [];
const fail = (file, line, message) => failures.push({ file, line, message });

// ---------------------------------------------------------------- Markdown

function markdownFiles() {
  const found = ["README.md", "ARCHITECTURE.md", "AGENTS.md", "CHANGELOG.md"];
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), {
      withFileTypes: true,
    })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md")) found.push(path);
    }
  };
  walk("docs");
  if (existsSync(join(root, "examples/README.md")))
    found.push("examples/README.md");
  return found.filter((path) => existsSync(join(root, path))).sort();
}

/** Splits a document into lines, marking those inside a fenced block. */
function parseMarkdown(path) {
  const lines = read(path).split("\n");
  const parsed = [];
  const blocks = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    const marker = /^(\s*)(`{3,}|~{3,})(.*)$/u.exec(text);
    if (fence === null && marker !== null) {
      fence = {
        marker: marker[2],
        indent: marker[1].length,
        language: marker[3].trim(),
        startLine: index + 1,
        body: [],
      };
      parsed.push({ text, line: index + 1, code: true });
      continue;
    }
    if (fence !== null) {
      parsed.push({ text, line: index + 1, code: true });
      if (
        marker !== null &&
        marker[2].startsWith(fence.marker) &&
        marker[3].trim() === ""
      ) {
        blocks.push(fence);
        fence = null;
      } else {
        fence.body.push(text.slice(Math.min(fence.indent, text.length)));
      }
      continue;
    }
    parsed.push({ text, line: index + 1, code: false });
  }
  return { path, lines: parsed, blocks };
}

const stripInlineCode = (text) => text.replace(/`[^`]*`/gu, "");

/** The text of a heading as GitHub sees it before making an anchor. */
function headingText(raw) {
  return raw
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/`/gu, "")
    .replace(/(\*\*|__)(.*?)\1/gu, "$2")
    .replace(/(^|\s)[*_](\S.*?)[*_](?=\s|$)/gu, "$1$2")
    .trim();
}

/** GitHub's heading-to-anchor rule, without the duplicate suffix. */
function slug(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /gu, "-");
}

function headingsOf(document) {
  const headings = [];
  const seen = new Map();
  for (const { text, line, code } of document.lines) {
    if (code) continue;
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/u.exec(text);
    if (match === null) continue;
    const title = headingText(match[2]);
    const base = slug(title);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headings.push({
      level: match[1].length,
      raw: match[2],
      title,
      anchor: count === 0 ? base : `${base}-${count}`,
      line,
    });
  }
  return headings;
}

function checkLinksAndHeadings(documents) {
  const anchors = new Map();
  for (const document of documents) {
    const headings = headingsOf(document);
    anchors.set(document.path, new Set(headings.map((h) => h.anchor)));
    const titles = new Map();
    for (const heading of headings) {
      if (HISTORY_EXEMPT.has(document.path)) break;
      const first = titles.get(heading.title);
      if (first !== undefined)
        fail(
          document.path,
          heading.line,
          `heading "${heading.title}" repeats the heading on line ${first}`,
        );
      else titles.set(heading.title, heading.line);
    }
  }
  const link = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gu;
  for (const document of documents) {
    for (const { text, line, code } of document.lines) {
      if (code) continue;
      for (const match of stripInlineCode(text).matchAll(link)) {
        const target = match[1];
        if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) continue;
        const [pathPart, anchor] = target.split("#");
        const targetPath =
          pathPart === ""
            ? document.path
            : rel(resolve(root, dirname(document.path), pathPart));
        if (targetPath.startsWith("..")) {
          fail(document.path, line, `link ${target} leaves the repository`);
          continue;
        }
        if (!existsSync(join(root, targetPath))) {
          fail(document.path, line, `link ${target}: no such file`);
          continue;
        }
        if (anchor === undefined || anchor === "") continue;
        const known = anchors.get(targetPath);
        if (known === undefined) {
          fail(
            document.path,
            line,
            `link ${target}: ${targetPath} is not a checked Markdown file`,
          );
        } else if (!known.has(anchor)) {
          fail(
            document.path,
            line,
            `link ${target}: no heading in ${targetPath} has the anchor #${anchor}`,
          );
        }
      }
    }
  }
}

function checkWording(documents) {
  for (const document of documents) {
    if (HISTORY_EXEMPT.has(document.path)) continue;
    for (const { text, line } of document.lines) {
      // A quoted test name or a code span is an identifier, not prose.
      const prose = text.replace(/`[^`]*`/gu, "").replace(/"[^"]*"/gu, "");
      for (const { pattern, name } of BANNED)
        if (pattern.test(prose))
          fail(document.path, line, `${name} is not used in the guides`);
    }
  }
}

/** Rows of every table in a section, as arrays of trimmed cells. */
function tablesIn(document, fromLine, toLine) {
  const rows = [];
  for (const { text, line, code } of document.lines) {
    if (code || line <= fromLine || line >= toLine) continue;
    if (!text.trim().startsWith("|")) continue;
    const cells = text
      .trim()
      .replace(/^\|/u, "")
      .replace(/\|$/u, "")
      .split(/(?<!\\)\|/u)
      .map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    rows.push({ cells, line });
  }
  return rows;
}

function sections(document, level) {
  const headings = headingsOf(document);
  const result = [];
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index];
    if (heading.level !== level) continue;
    const next = headings
      .slice(index + 1)
      .find((candidate) => candidate.level <= level);
    result.push({
      heading,
      from: heading.line,
      to: next === undefined ? Number.POSITIVE_INFINITY : next.line,
    });
  }
  return result;
}

const codeSpan = (cell) => /^`([^`]+)`$/u.exec(cell)?.[1] ?? null;

// ------------------------------------------------------- TypeScript program

const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  types: ["node"],
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: false,
  verbatimModuleSyntax: true,
  skipLibCheck: true,
  noEmit: true,
};

/** The declaration file of each package subpath: "." -> dist/src/index.d.ts. */
function subpathDeclarations() {
  const result = new Map();
  for (const [subpath, target] of Object.entries(PACKAGE.exports))
    result.set(subpath, join(root, target.types));
  return result;
}

function kindOf(symbol, checker) {
  const target =
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  if (target.flags & ts.SymbolFlags.Class) return "class";
  if (target.flags & ts.SymbolFlags.Function) return "function";
  if (target.flags & ts.SymbolFlags.Variable) return "constant";
  return "type";
}

function exportsOf(program, declarationPath) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(declarationPath);
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) return null;
  const result = new Map();
  for (const symbol of checker.getExportsOfModule(moduleSymbol))
    result.set(symbol.getName(), kindOf(symbol, checker));
  return result;
}

function loopOptionFields(program, declarations) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(declarations.get("./loop"));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  const symbol = moduleSymbol
    ? checker
        .getExportsOfModule(moduleSymbol)
        .find((candidate) => candidate.getName() === "AgentLoopOptions")
    : undefined;
  if (symbol === undefined) return null;
  return checker
    .getDeclaredTypeOfSymbol(symbol)
    .getProperties()
    .map((property) => property.getName());
}

// ------------------------------------------------------------------ API.md

/** `/loop` in a heading names the subpath `./loop`. */
function apiSections(document) {
  const result = new Map();
  for (const section of sections(document, 2)) {
    const name = codeSpan(section.heading.raw);
    if (name === null || !name.startsWith("/")) continue;
    result.set(`.${name}`, section);
  }
  return result;
}

function checkApi(document, program, declarations) {
  const found = apiSections(document);
  const documented = new Set();
  const namesBySubpath = new Map();
  for (const [subpath, declarationPath] of declarations) {
    if (subpath === ".") continue;
    const exported = exportsOf(program, declarationPath);
    if (exported === null) {
      fail(API_DOC, 1, `${rel(declarationPath)} is not built; run the build`);
      continue;
    }
    const section = found.get(subpath);
    if (section === undefined) {
      fail(
        API_DOC,
        1,
        `no section for the subpath ${subpath}: add a heading "## \`${subpath.slice(1)}\`"`,
      );
      continue;
    }
    const listed = new Map();
    for (const { cells, line } of tablesIn(
      document,
      section.from,
      section.to,
    )) {
      const name = codeSpan(cells[0] ?? "");
      if (name === null) continue;
      if (listed.has(name))
        fail(API_DOC, line, `\`${name}\` is listed twice in ${subpath}`);
      listed.set(name, line);
      const kind = exported.get(name);
      if (kind === undefined) {
        fail(API_DOC, line, `\`${name}\` is not exported from ${subpath}`);
        continue;
      }
      if (cells[1] !== kind)
        fail(
          API_DOC,
          line,
          `\`${name}\` is a ${kind}; the table says "${cells[1] ?? ""}"`,
        );
      const description = cells[2] ?? "";
      if (description === "")
        fail(API_DOC, line, `\`${name}\` has no description`);
      else if (description.length > MAX_API_DESCRIPTION)
        fail(
          API_DOC,
          line,
          `the description of \`${name}\` has ${description.length} characters; the limit is ${MAX_API_DESCRIPTION}`,
        );
      if ((cells[3] ?? "") === "")
        fail(API_DOC, line, `\`${name}\` names no guide`);
    }
    for (const [name, kind] of exported) {
      documented.add(name);
      if (!namesBySubpath.has(subpath)) namesBySubpath.set(subpath, []);
      namesBySubpath.get(subpath).push(name);
      if (!listed.has(name))
        fail(
          API_DOC,
          section.heading.line,
          `${subpath} exports the ${kind} \`${name}\`, which has no row`,
        );
    }
  }
  for (const subpath of found.keys())
    if (!declarations.has(subpath))
      fail(
        API_DOC,
        found.get(subpath).heading.line,
        `${subpath} is not a subpath in package.json exports`,
      );
  const rootExports = exportsOf(program, declarations.get("."));
  for (const name of rootExports?.keys() ?? [])
    if (!documented.has(name))
      fail(
        API_DOC,
        1,
        `the root exports \`${name}\`, which no subpath section lists`,
      );
  // The root re-exports a subpath whole or not at all (`/node`, for one, is
  // left out), so a name missing from the root is a forgotten re-export
  // only when the rest of its subpath is there.
  if (rootExports !== null)
    for (const [subpath, names] of namesBySubpath) {
      const missing = names.filter((name) => !rootExports.has(name));
      if (missing.length > 0 && missing.length < names.length)
        for (const name of missing)
          fail(
            API_DOC,
            found.get(subpath)?.heading.line ?? 1,
            `\`${name}\` of ${subpath} is not exported from the root, and the rest of ${subpath} is`,
          );
    }
  // The table of subpaths at the top names every subpath, and only those.
  const firstSection = Math.min(
    ...[...found.values()].map((section) => section.from),
    Number.MAX_SAFE_INTEGER,
  );
  const overview = new Map();
  for (const { cells, line } of tablesIn(document, 0, firstSection)) {
    const name = codeSpan(cells[0]?.replace(/^\[(.*)\]\(.*\)$/u, "$1") ?? "");
    if (name !== null && (name === "." || name.startsWith("/")))
      overview.set(name === "." ? "." : `.${name}`, line);
  }
  for (const subpath of declarations.keys())
    if (!overview.has(subpath))
      fail(API_DOC, 1, `the table of subpaths has no row for ${subpath}`);
  for (const [subpath, line] of overview)
    if (!declarations.has(subpath))
      fail(API_DOC, line, `${subpath} is not a subpath in package.json`);
}

function printApiSkeleton(document, program, declarations) {
  const found = apiSections(document);
  for (const [subpath, declarationPath] of declarations) {
    if (subpath === ".") continue;
    const exported = exportsOf(program, declarationPath) ?? new Map();
    const current = new Map();
    const section = found.get(subpath);
    if (section !== undefined)
      for (const { cells } of tablesIn(document, section.from, section.to)) {
        const name = codeSpan(cells[0] ?? "");
        if (name !== null) current.set(name, cells);
      }
    console.log(`## \`${subpath.slice(1)}\`\n`);
    console.log("| Name | Kind | What it is | Guide |");
    console.log("| --- | --- | --- | --- |");
    const order = { function: 0, class: 1, constant: 2, type: 3 };
    const names = [...exported.keys()].sort(
      (a, b) =>
        order[exported.get(a)] - order[exported.get(b)] || a.localeCompare(b),
    );
    for (const name of names) {
      const cells = current.get(name);
      console.log(
        `| \`${name}\` | ${exported.get(name)} | ${cells?.[2] ?? ""} | ${cells?.[3] ?? ""} |`,
      );
    }
    console.log("");
  }
}

// --------------------------------------------------------------- EVENTS.md

async function checkEvents(document) {
  const projection = await import(
    pathToFileURL(join(root, "dist/src/projection.js")).href
  );
  const types = new Set(Object.values(projection.EVENT_TYPES));
  const headings = new Map();
  for (const heading of headingsOf(document)) {
    const name = codeSpan(heading.raw);
    if (name !== null && /^[a-z]+(\.[a-z]+)+$/u.test(name))
      headings.set(name, heading.line);
  }
  for (const type of types)
    if (!headings.has(type))
      fail(EVENTS_DOC, 1, `EVENT_TYPES has "${type}", which has no heading`);
  for (const [name, line] of headings)
    if (!types.has(name))
      fail(EVENTS_DOC, line, `the heading \`${name}\` is not in EVENT_TYPES`);
}

// ----------------------------------------------------------------- LOOP.md

function checkLoopOptions(document, fields) {
  if (fields === null) {
    fail(LOOP_DOC, 1, "AgentLoopOptions was not found in the built library");
    return;
  }
  const section = sections(document, 2).find(
    (candidate) => candidate.heading.title === "Options",
  );
  if (section === undefined) {
    fail(LOOP_DOC, 1, 'there is no "## Options" section');
    return;
  }
  const listed = new Map();
  for (const { cells, line } of tablesIn(document, section.from, section.to)) {
    const name = codeSpan(cells[0] ?? "");
    if (name !== null) listed.set(name, line);
  }
  for (const field of fields)
    if (!listed.has(field))
      fail(
        LOOP_DOC,
        section.heading.line,
        `AgentLoopOptions.${field} is not in the options table`,
      );
  for (const [name, line] of listed)
    if (!fields.includes(name))
      fail(LOOP_DOC, line, `\`${name}\` is not a field of AgentLoopOptions`);
}

// ------------------------------------------------------------ field tables

/**
 * The names a table has to hold for a type: its fields; for a union, every
 * member's fields and every value of `type`; and for a field that is a list
 * of unnamed objects, their fields too.
 */
function fieldNames(checker, type, nested = true) {
  const names = new Set();
  for (const member of type.isUnion() ? type.types : [type]) {
    for (const property of member.getProperties()) {
      names.add(property.getName());
      const propertyType = checker.getTypeOfSymbol(property);
      if (property.getName() === "type" && propertyType.isStringLiteral())
        names.add(propertyType.value);
      const element = checker.isArrayType(propertyType)
        ? checker.getTypeArguments(propertyType)[0]
        : undefined;
      if (nested && element?.symbol?.getName() === "__type")
        for (const name of fieldNames(checker, element, false)) names.add(name);
    }
  }
  return names;
}

/** `<!-- fields: TypeName -->` marks the table that follows it. */
function checkFieldTables(documents, program, declarations) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(declarations.get("."));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  const exported = new Map(
    (moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []).map(
      (symbol) => [symbol.getName(), symbol],
    ),
  );
  const marked = new Set();
  for (const document of documents) {
    document.lines.forEach(({ text, line, code }, index) => {
      const name = code ? null : /^<!-- fields: (\w+) -->$/u.exec(text)?.[1];
      if (name == null) return;
      marked.add(name);
      const symbol = exported.get(name);
      if (symbol === undefined) {
        fail(document.path, line, `\`${name}\` is not exported by the package`);
        return;
      }
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      const rest = document.lines.slice(index + 1);
      const start = rest.findIndex((entry) => entry.text.startsWith("|"));
      const end = rest.findIndex(
        (entry, at) => at > start && !entry.text.startsWith("|"),
      );
      const table = rest
        .slice(start, end === -1 ? undefined : end)
        .map((entry) => entry.text)
        .join("\n");
      const listed = new Set(
        [...table.matchAll(/`([^`]+)`/gu)].flatMap(
          (match) => match[1].match(/[A-Za-z_]\w*/gu) ?? [],
        ),
      );
      for (const field of fieldNames(
        checker,
        checker.getDeclaredTypeOfSymbol(target),
      ))
        if (!listed.has(field))
          fail(
            document.path,
            line,
            `the table of \`${name}\` does not name its field \`${field}\``,
          );
    });
  }
  for (const name of FIELD_TABLES)
    if (!marked.has(name))
      fail("docs", 1, `no table is marked <!-- fields: ${name} -->`);
}

// ------------------------------------------------------------- `ts` blocks

function collectSnippets(documents) {
  rmSync(SNIPPET_DIR, { recursive: true, force: true });
  mkdirSync(SNIPPET_DIR, { recursive: true });
  const snippets = [];
  for (const document of documents) {
    let count = 0;
    for (const block of document.blocks) {
      if (block.language !== "ts") continue;
      count += 1;
      const first = block.body[0] ?? "";
      if (first.startsWith("// Fragment")) {
        if (!/^\/\/ Fragment: assumes \S/u.test(first))
          fail(
            document.path,
            block.startLine + 1,
            'a fragment starts with "// Fragment: assumes <names> from <where>."',
          );
        checkFragmentSyntax(document, block);
        continue;
      }
      const isModule = block.body.some((line) =>
        /^\s*(import|export)\b/u.test(line),
      );
      const file = join(
        SNIPPET_DIR,
        `${document.path.replace(/[^a-z0-9]+/giu, "-")}-${count}.ts`,
      );
      // A block with no import or export would share one global scope with
      // every other such block.
      const source =
        block.body.join("\n") + (isModule ? "\n" : "\nexport {};\n");
      writeFileSync(file, source);
      snippets.push({ file, path: document.path, startLine: block.startLine });
    }
  }
  return snippets;
}

/**
 * A fragment is not compiled, because the names it assumes are not there.
 * It is still parsed, so a mistyped bracket or keyword fails the check.
 */
function checkFragmentSyntax(document, block) {
  const text = block.body.join("\n");
  const source = ts.createSourceFile(
    "fragment.mts",
    text,
    ts.ScriptTarget.ES2022,
    false,
    ts.ScriptKind.TS,
  );
  const { diagnostics = [] } = ts.transpileModule(text, {
    fileName: "fragment.mts",
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  for (const diagnostic of diagnostics) {
    const position =
      diagnostic.start === undefined
        ? 0
        : source.getLineAndCharacterOfPosition(diagnostic.start).line;
    fail(
      document.path,
      block.startLine + 1 + position,
      `the fragment is not valid TypeScript: TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
    );
  }
}

function checkSnippets(program, snippets) {
  const byFile = new Map(snippets.map((snippet) => [snippet.file, snippet]));
  for (const snippet of snippets) {
    const source = program.getSourceFile(snippet.file);
    const diagnostics = [
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source),
    ];
    for (const diagnostic of diagnostics) {
      const owner = byFile.get(diagnostic.file?.fileName ?? "") ?? snippet;
      const position =
        diagnostic.file && diagnostic.start !== undefined
          ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line
          : 0;
      fail(
        owner.path,
        owner.startLine + 1 + position,
        `the \`ts\` block does not typecheck: TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
      );
    }
  }
}

// ------------------------------------------------------------------ README

function checkInstallLine(document) {
  const expected = `#v${PACKAGE.version}`;
  let seen = false;
  for (const { text, line } of document.lines) {
    const match = /npm install github:[\w./-]+(#\S+)?/u.exec(text);
    if (match === null) continue;
    seen = true;
    if (match[1] !== expected)
      fail(
        document.path,
        line,
        `the install line pins ${match[1] ?? "no tag"}; package.json is at ${expected.slice(1)}`,
      );
  }
  if (!seen) fail(document.path, 1, "there is no pinned install line");
}

function checkStatusLine(document) {
  let seen = false;
  for (const { text, line, code } of document.lines) {
    if (code) continue;
    const match = /^\*\*Status:\*\* version (\S+?)\.(?:\s|$)/u.exec(text);
    if (match === null) continue;
    seen = true;
    if (match[1] !== PACKAGE.version)
      fail(
        document.path,
        line,
        `the status line says version ${match[1]}; package.json is at ${PACKAGE.version}`,
      );
  }
  if (!seen)
    fail(document.path, 1, 'there is no "**Status:** version X.Y.Z." line');
}

// ------------------------------------------------------------- CRASH-CASES

/** The name of every `test("...")` and `it("...")` under `test/`. */
function testNames() {
  const names = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      // test.skip("..."), test.only("...")
      if (ts.isPropertyAccessExpression(callee)) callee = callee.expression;
      const [first] = node.arguments;
      if (
        ts.isIdentifier(callee) &&
        (callee.text === "test" || callee.text === "it") &&
        first !== undefined &&
        (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
      )
        names.add(first.text.replace(/\s+/gu, " ").trim());
    }
    ts.forEachChild(node, visit);
  };
  for (const entry of readdirSync(join(root, TEST_DIR))) {
    if (!entry.endsWith(".ts")) continue;
    const path = `${TEST_DIR}/${entry}`;
    visit(ts.createSourceFile(path, read(path), ts.ScriptTarget.ES2022, false));
  }
  return names;
}

/**
 * The double-quoted phrases of a document outside code, each with the line
 * it starts on. A code span outside a phrase is skipped, so a quote inside
 * one (`kind: "actions"`) opens nothing. Inside a phrase a code span is
 * part of the phrase, backticks included, because test names have them.
 */
function quotedPhrases(document) {
  const phrases = [];
  let open = null;
  for (const { text, line, code } of document.lines) {
    if (code) continue;
    // No phrase runs past the end of its paragraph, list item or table row,
    // so one unclosed quote is one problem and not a run of them.
    const startsBlock =
      text.trim() === "" || /^\s*([-*+]|\d+\.)\s|^\s*\|/u.test(text);
    if (startsBlock && open !== null) {
      phrases.push({ ...open, closed: false });
      open = null;
    }
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      if (character === "`") {
        const end = text.indexOf("`", index + 1);
        const stop = end < 0 ? text.length - 1 : end;
        if (open !== null) open.text += text.slice(index, stop + 1);
        index = stop;
      } else if (character === '"') {
        if (open === null) open = { line, text: "" };
        else {
          phrases.push({ ...open, closed: true });
          open = null;
        }
      } else if (open !== null) open.text += character;
    }
    if (open !== null) open.text += " ";
  }
  if (open !== null) phrases.push({ ...open, closed: false });
  return phrases.map((phrase) => ({
    ...phrase,
    // Line wraps, list indentation and table padding are not part of a name.
    text: phrase.text.replace(/\s+/gu, " ").trim(),
  }));
}

function checkTestNames(document) {
  const names = testNames();
  for (const phrase of quotedPhrases(document)) {
    if (!phrase.closed)
      fail(document.path, phrase.line, "a double quote is not closed");
    else if (!names.has(phrase.text))
      fail(
        document.path,
        phrase.line,
        `no test in ${TEST_DIR}/ is named "${phrase.text.length > 90 ? `${phrase.text.slice(0, 90)}...` : phrase.text}". In this file double quotes are for test names only`,
      );
  }
}

// -------------------------------------------------------------------- main

const documents = markdownFiles().map(parseMarkdown);
const byPath = new Map(documents.map((document) => [document.path, document]));
const declarations = subpathDeclarations();
const missing = [...declarations.values()].filter((path) => !existsSync(path));
if (missing.length > 0) {
  console.error(
    `docs check: ${rel(missing[0])} does not exist. Run \`npm run build\` first.`,
  );
  process.exit(2);
}

const snippets = collectSnippets(documents);
const program = ts.createProgram({
  rootNames: [...declarations.values(), ...snippets.map((s) => s.file)],
  options: COMPILER_OPTIONS,
});

if (process.argv.includes("--api-skeleton")) {
  printApiSkeleton(byPath.get(API_DOC), program, declarations);
  process.exit(0);
}

checkLinksAndHeadings(documents);
checkWording(documents);
if (byPath.has(API_DOC)) checkApi(byPath.get(API_DOC), program, declarations);
else fail(API_DOC, 1, "the file does not exist");
await checkEvents(byPath.get(EVENTS_DOC));
checkLoopOptions(byPath.get(LOOP_DOC), loopOptionFields(program, declarations));
checkFieldTables(documents, program, declarations);
checkSnippets(program, snippets);
checkInstallLine(byPath.get("README.md"));
checkStatusLine(byPath.get("README.md"));
if (byPath.has(CRASH_DOC)) checkTestNames(byPath.get(CRASH_DOC));
else fail(CRASH_DOC, 1, "the file does not exist");

if (failures.length > 0) {
  failures.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const { file, line, message } of failures)
    console.error(`${file}:${line}: ${message}`);
  console.error(`\ndocs check: ${failures.length} problem(s)`);
  process.exit(1);
}
console.log(
  `docs check: ${documents.length} documents, ${snippets.length} complete \`ts\` blocks, ${declarations.size} subpaths: ok`,
);
