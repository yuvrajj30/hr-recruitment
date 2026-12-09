// Operator scripts that act on a database through the owner connection (set-password) must say which database they
// are on and act only when the operator names that same database (release-readiness S11, as the release scripts do).
// Pure, so it can be tested without a database.

// `--database name` or `--database=name`; null when not given.
export function databaseArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith("--database=")) return a.slice("--database=".length).trim() || null;
    if (a === "--database") return argv[i + 1]?.trim() || null;
  }
  return null;
}

// The operator's words that go before the script's own: the arguments other than --database and its value.
export function otherArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--database") { i += 1; continue; }
    if (a.startsWith("--database=")) continue;
    out.push(a);
  }
  return out;
}

// Null when the script may go on; otherwise the message to stop with. Database names are not secret.
export function targetProblem(connectedTo: string, named: string | null): string | null {
  if (!named) return `This connection is to the database "${connectedTo}". Say so to go on: add  --database ${connectedTo}`;
  if (named !== connectedTo) return `You named the database "${named}", but this connection is to "${connectedTo}". Nothing was changed.`;
  return null;
}
