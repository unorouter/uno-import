// Server-side fetch of a URL that is not a constant must go through
// src/adapters/asset-fetch.ts. Bun's fetch also reads file:// and reaches
// loopback, so one unguarded call on a card-supplied URL leaks the pod.
// Escape hatch for a URL that cannot carry user input: `// fetch-ok: <reason>`.
import ts from "typescript";
import { Glob } from "bun";

const GUARD = "src/adapters/asset-fetch.ts"; // configures @unorouter/safe-fetch, the only guard
const constantOrigin = /^(https:\/\/[^/\s${}]+\/|\/)/;

function safeArg(arg: ts.Expression | undefined): boolean {
  if (!arg) return false;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return true;
  if (ts.isTemplateExpression(arg)) return constantOrigin.test(arg.head.text);
  if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return ts.isStringLiteral(arg.left) && constantOrigin.test(arg.left.text);
  return false;
}

const problems: string[] = [];
for await (const file of new Glob("src/**/*.ts").scan(".")) {
  if (file === GUARD) continue;
  const text = await Bun.file(file).text();
  const lines = text.split("\n");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "fetch" &&
      !safeArg(node.arguments[0])
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart()).line;
      const escaped = [lines[line], lines[line - 1]].some((l) => l?.includes("// fetch-ok:"));
      if (!escaped) problems.push(`${file}:${line + 1}  fetch(${node.arguments[0]?.getText(sf) ?? ""})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (problems.length) {
  console.error(
    `unguarded fetch of a non-constant URL (use ${GUARD}, or mark // fetch-ok: <why it cannot carry user input>):\n` +
      problems.join("\n"),
  );
  process.exit(1);
}
