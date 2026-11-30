/**
 * Source-scan guard for the chat publication lock order
 * (`doc/chat-publication-lock-order-audit-2026-11-29.md`).
 *
 * The documented order is endpoint, issue, conversation, publication. A writer
 * that holds the issue `FOR UPDATE` and then updates a waiting conversation
 * (`runUpdate`, `resumeSlackConversation`) is class IC. A writer that locks the
 * conversation BEFORE the issue deadlocks with it, and with the issue-then-
 * `FOR SHARE` conversation re-read that `processSlackSessionStop` takes.
 *
 * `findConversationBeforeIssueLocks` reads one source file and returns every
 * function body in which a conversation row lock precedes an issue row lock.
 * A conversation row lock is one of:
 *   - a drizzle `.for(...)` chain that reads `chatConversations` (the `of`
 *     option narrows the lock target, as in `settleSlackConversation`), also
 *     through a local `const query = () => ...from(chatConversations)` builder;
 *   - a `lockPublicationScope` / `lockPublicationScopes` call that passes a
 *     conversation id;
 *   - a raw `sql` template with a `FOR ...` clause on `chat_conversations`.
 * An issue row lock is the same shapes on `issues` / `issues`.
 *
 * An issue lock taken with a literal `{ noWait: true }` options object never waits, so it cannot close a cycle and
 * is not reported.
 *
 * Limits, so the guard is not read as proof: it is lexical and local to one
 * function body (a transaction callback or a named function). It does not follow
 * a call into another function, so a conversation lock taken by a helper before
 * the caller's issue lock is invisible, and two locks on different branches of
 * one body read as one sequence. It narrows the audit's by-hand classification
 * to a check that fails when a new writer is written in the wrong order.
 */
import { blankNonCode } from "./blank-non-code.js";

export type LockOrderViolation = {
  file: string;
  /** 1-based line of the conversation lock that comes first. */
  conversationLine: number;
  /** 1-based line of the issue lock that follows it. */
  issueLine: number;
  /** Nearest named function that encloses the conversation lock, to name the writer. */
  writer: string | null;
};

type LockEvent = { kind: "conversation" | "issue"; pos: number; noWait: boolean };

const CONTROL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with"]);
const JOIN_TABLE = /\.(?:from|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin)\(\s*([A-Za-z_$][\w$]*)/g;
const RAW_LOCK = /\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b(?:\s+of\s+([\w.,\s]+?))?(?=\s*(?:nowait|skip\s+locked|$|[;)`]|\blimit\b|\border\b))/i;

function tableKind(name: string): LockEvent["kind"] | null {
  if (name === "chatConversations" || name === "chat_conversations") return "conversation";
  if (name === "issues") return "issue";
  return null;
}

/** Index of the `)` that closes the `(` at `open`, or -1. */
function matchingClose(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Split `text` on commas that are not nested in (), [] or {}. */
function topLevelArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** Start of the statement that contains `pos`: the nearest `;`, `{` or `}` at the same paren depth. */
function statementStart(code: string, pos: number): number {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const c = code[i];
    if (c === ")" || c === "]") depth++;
    else if (c === "(" || c === "[") {
      if (depth === 0) return i + 1;
      depth--;
    } else if (depth === 0 && (c === ";" || c === "{" || c === "}")) return i + 1;
  }
  return 0;
}

type FunctionBody = { start: number; end: number; name: string | null };

/** Start of the parameter list in `text` that ends at its last `)`, or -1. */
function paramsStart(text: string): number {
  let depth = 0;
  for (let k = text.length - 1; k >= 0; k--) {
    if (text[k] === ")") depth++;
    else if (text[k] === "(" && --depth === 0) return k;
  }
  return -1;
}

/** Name bound to an arrow function whose `=>` ends `before`: `const name = async (...) =>` or `name: (...) =>`. */
function arrowName(before: string): string | null {
  let head = before.slice(0, -2).trimEnd();
  const returnType = /\)\s*(?::\s*[^{};=()]*)?$/.exec(head);
  if (returnType) {
    const start = paramsStart(head.slice(0, head.length - returnType[0].length + 1));
    if (start < 0) return null;
    head = head.slice(0, start);
  } else head = head.replace(/[A-Za-z_$][\w$]*$/, "");
  head = head.trimEnd().replace(/\basync$/, "").trimEnd();
  return /([A-Za-z_$][\w$]*)\s*(?::\s*[^=;{}()]*)?(?:=|:)$/.exec(head)?.[1] ?? null;
}

/** Function-body ranges: `{` that follows `=>`, or the `)` of a non-control parameter list. */
function functionBodies(code: string): FunctionBody[] {
  const bodies: FunctionBody[] = [];
  const open: Array<{ at: number; isFunction: boolean; name: string | null }> = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "{") {
      const before = code.slice(Math.max(0, i - 400), i).trimEnd();
      let isFunction = before.endsWith("=>");
      let name = isFunction ? arrowName(before) : null;
      if (!isFunction) {
        // `name(args) {` or `name(args): ReturnType {`; not `if (...) {` and friends.
        const header = /\)\s*(?::\s*[^{};=()]*)?$/.exec(before);
        if (header) {
          const k = paramsStart(before.slice(0, before.length - header[0].length + 1));
          const word = /([A-Za-z_$][\w$]*)\s*$/.exec(before.slice(0, Math.max(0, k)))?.[1];
          isFunction = k >= 0 && !(word && CONTROL_KEYWORDS.has(word));
          name = isFunction && word && word !== "function" ? word : null;
        }
      }
      open.push({ at: i, isFunction, name });
    } else if (c === "}") {
      const top = open.pop();
      if (top?.isFunction) bodies.push({ start: top.at, end: i, name: top.name });
    }
  }
  if (open.length > 0) throw new Error("unbalanced braces: the lexer lost sync");
  return bodies;
}

/** Tables read by each local `const name = (...) => <statement>` query builder. */
function queryBuilders(code: string): Map<string, Set<string>> {
  const builders = new Map<string, Set<string>>();
  for (const m of code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^()]*\)\s*=>/g)) {
    const from = m.index + m[0].length;
    let depth = 0;
    let end = from;
    for (; end < code.length; end++) {
      const c = code[end];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      if (depth < 0 || (depth === 0 && c === ";")) break;
    }
    const tables = new Set<string>();
    for (const t of code.slice(from, end).matchAll(JOIN_TABLE)) tables.add(t[1]!);
    if (tables.size > 0) builders.set(m[1]!, tables);
  }
  return builders;
}

function collectEvents(source: string): LockEvent[] {
  const code = blankNonCode(source);
  const builders = queryBuilders(code);
  const events: LockEvent[] = [];

  // Drizzle `.for(mode, { of })` chains.
  for (const m of code.matchAll(/\.for\(/g)) {
    const close = matchingClose(code, m.index + m[0].length - 1);
    const chain = code.slice(statementStart(code, m.index), m.index);
    const tables = new Set<string>();
    for (const t of chain.matchAll(JOIN_TABLE)) tables.add(t[1]!);
    for (const name of chain.matchAll(/\b([A-Za-z_$][\w$]*)\(\)/g)) {
      for (const t of builders.get(name[1]!) ?? []) tables.add(t);
    }
    // `.for("update", { of: chatEndpoints })` narrows the lock target.
    const options = code.slice(m.index, close);
    const lockOptions = (topLevelArgs(code.slice(m.index + m[0].length, close))[1] ?? "").trim();
    const noWait = /^\{[^{}]*\}$/.test(lockOptions) && /\bnoWait\s*:\s*true\b/.test(lockOptions);
    const of = /\bof\s*:\s*\[?\s*([\w$,\s]+?)\s*\]?\s*(?:[,}]|$)/.exec(options)?.[1];
    const targets = of ? of.split(",").map((s) => s.trim()) : [...tables];
    for (const name of targets) {
      const kind = tableKind(name);
      if (kind) events.push({ kind, pos: m.index, noWait });
    }
  }

  // Shared helper calls: a non-null conversation id locks the conversation.
  for (const m of code.matchAll(/\blockPublicationScopes?\(/g)) {
    const open = m.index + m[0].length - 1;
    const scope = topLevelArgs(code.slice(open + 1, matchingClose(code, open)))[1] ?? "";
    const plural = m[0].startsWith("lockPublicationScopes");
    const noWait = /\bnoWait\s*:\s*true\b/.test(code.slice(open, matchingClose(code, open)));
    const locks = plural
      ? /\bconversationIds\b(?!\s*:\s*\[\s*\])/.test(scope)
      : /\bconversationId\b(?!\s*:\s*null\s*(?:[,}]|$))/.test(scope);
    if (locks) events.push({ kind: "conversation", pos: m.index, noWait });
  }

  // Raw SQL: a FOR clause naming the table it locks.
  for (const m of source.matchAll(/\bsql\s*`([^`]*)`/g)) {
    const text = m[1]!;
    const flat = text.replace(/\s+/g, " ");
    const lock = RAW_LOCK.exec(flat);
    if (!lock) continue;
    const before = text.slice(0, lock.index).replace(/\s+/g, " ");
    const targets = lock[1]
      ? lock[1].split(",").map((s) => s.trim().split(/\s+/)[0]!)
      : [...before.matchAll(/\b(?:from|join)\s+(?:"?\w+"?\.)?"?(\w+)"?/gi)].map((t) => t[1]!);
    const noWait = /^\s*nowait\b/i.test(flat.slice(lock.index + lock[0].length));
    for (const name of targets) {
      const kind = tableKind(name);
      if (kind) events.push({ kind, pos: m.index, noWait });
    }
  }
  return events;
}

export function findConversationBeforeIssueLocks(file: string, source: string): LockOrderViolation[] {
  if (!/chatConversations|chat_conversations|lockPublicationScope/.test(source)) return [];
  const bodies = functionBodies(blankNonCode(source));
  const enclosing = (pos: number) =>
    bodies.filter((b) => b.start <= pos && pos < b.end).sort((a, b) => b.start - a.start);
  const innermost = (pos: number) => enclosing(pos)[0]?.start ?? -1;
  const byBody = new Map<number, LockEvent[]>();
  for (const event of collectEvents(source)) {
    const key = innermost(event.pos);
    byBody.set(key, [...(byBody.get(key) ?? []), event]);
  }
  const lineOf = (pos: number) => source.slice(0, pos).split("\n").length;
  const violations: LockOrderViolation[] = [];
  for (const events of byBody.values()) {
    events.sort((a, b) => a.pos - b.pos);
    const conversation = events.find((e) => e.kind === "conversation");
    const issue = conversation && events.find((e) => e.kind === "issue" && !e.noWait && e.pos > conversation.pos);
    if (conversation && issue) {
      violations.push({
        file,
        conversationLine: lineOf(conversation.pos),
        issueLine: lineOf(issue.pos),
        writer: enclosing(conversation.pos).find((b) => b.name)?.name ?? null,
      });
    }
  }
  return violations;
}
