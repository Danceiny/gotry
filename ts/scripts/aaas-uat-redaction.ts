/**
 * What a UAT drill tool may say when something fails: never a credential (docs/ops/aaas-uat-drill.md).
 *
 * A host driver runs commands that carry credentials (`docker run -e AAAS_UAT_MYSQL_PASSWORD=…`) and reads what the
 * tools it started printed. Any of that can end up in an error message, in a log line or in a verdict, so every
 * message a driver formats goes through `redactSecrets` first. There are two rules, and a message has to pass both:
 *
 * - **by name**: `NAME=value` (the value quoted or bare) where NAME contains PASSWORD, SECRET, TOKEN, KEY or
 *   CREDENTIAL, whatever the case, is printed as `NAME=<redacted>`. This covers values the driver was never told,
 *   such as a variable it inherited from the environment of the operator;
 * - **by value**: every secret value the driver itself holds is replaced wherever it occurs — in a command, in what a
 *   child process printed, in an exception message. A value of four characters or more is replaced as a substring;
 *   a shorter one only as a whole token, because a one- or two-character secret cannot be told apart from the text
 *   around it and replacing it blindly would make every message unreadable.
 *
 * The rest of a message is left alone, so a command stays diagnosable: `-e AAAS_UAT_MYSQL_PASSWORD=<redacted>`.
 * The function is idempotent, so a driver may redact a message that is already made of redacted parts.
 *
 * What the name rule alone does not promise: an unquoted value that contains whitespace (`NAME=a b`) is read up to
 * its first whitespace. Every value a driver holds as a secret is removed whole by the value rule first, so such a
 * value cannot leave a tail behind when it is the driver's own; a value the driver was never told and that contains
 * whitespace would.
 *
 * `redactJsonLines` is the same two rules for a text whose lines are JSON objects — a replica's log, which the
 * orchestrator parses line by line and drops a line it cannot parse. Rewriting such a line as text can make it
 * unparseable (a value that ends a string takes the closing quote with it), so there only the string literals of a
 * line are rewritten: a literal is decoded, redacted and encoded again, and everything outside a literal — the
 * numbers, the structure — is not a byte of the credential's doing and stays as it was.
 */

/** What a credential is printed as. */
export const REDACTED = '<redacted>'

const SECRET_NAME = /PASSWORD|SECRET|TOKEN|KEY|CREDENTIAL/i
/** `NAME=` where NAME is a whole identifier. The value is read separately, so that `FOO=SECRET_NAME=value` is seen through. */
const ASSIGNMENT = /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)=/g
/** The value of an assignment: quoted with either quote, or bare up to the next whitespace; a space after the `=` is still part of the assignment. */
const VALUE = /[ \t]*(?:"(?:[^"]*)"|'(?:[^']*)'|[^\s]+)/y
/** Below this length a value is only redacted where it stands as a whole token. */
const MIN_SUBSTRING_LENGTH = 4
/** One string literal of a JSON line, escapes included. */
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g

/** Whether an environment variable of this name carries a credential. */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name)
}

/** The values of the credential variables of an environment: what a driver holds as secrets without being told. */
export function secretValuesOf(environment: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(environment)
    .filter(([name, value]) => isSecretName(name) && typeof value === 'string')
    .map(([, value]) => value as string)
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function patternOf(value: string): string {
  const literal = escape(value)
  return value.length >= MIN_SUBSTRING_LENGTH ? literal : `(?<![\\w])${literal}(?![\\w])`
}

/** The two rules with their patterns compiled once, for a text that is redacted in many pieces. */
export interface Redactor {
  redact(text: string): string
}

export function createRedactor(secrets: Iterable<string>): Redactor {
  const values = [...new Set(secrets)].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
  if (values.length === 0) return { redact: redactNames }
  // One scan, longest value first: a shorter secret that is a prefix of a longer one cannot leave a tail behind, and
  // nothing this pass inserts is scanned again. A placeholder already in the text is matched first and kept.
  const byValue = new RegExp([escape(REDACTED), ...values.sort((a, b) => b.length - a.length).map(patternOf)].join('|'), 'g')
  return {
    redact(text: string): string {
      byValue.lastIndex = 0
      return redactNames(text.replace(byValue, match => (match === REDACTED ? match : REDACTED)))
    },
  }
}

/** The message a driver may print: no credential value it holds, and no value of a variable whose name says so. */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  return createRedactor(secrets).redact(text)
}

/**
 * The same two rules for a text whose lines are JSON objects. A line that holds no credential is returned as it is,
 * byte for byte. In a line that does, every string literal is decoded, redacted and encoded again; the numbers and
 * the structure of the line are never rewritten, so the line stays parseable. A line that is not JSON at all (the
 * torn last line of a log nobody can parse) is redacted as text.
 *
 * What this does not do, by design: a credential that coincides with a number or with the structure of a line is
 * not replaced. Rewriting either would make the line unparseable, and the orchestrator drops a line it cannot parse
 * — which would change what the drill reconciles, not only what it prints.
 */
export function redactJsonLines(text: string, secrets: Iterable<string>): string {
  const own = [...new Set(secrets)].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
  // The forms a value takes in the raw text: as it is, and as a JSON string escapes it.
  const inRawText = createRedactor([...own, ...own.map(value => JSON.stringify(value).slice(1, -1))])
  const inLiteral = createRedactor(own)
  return text.split('\n').map((line) => {
    const asText = inRawText.redact(line)
    if (asText === line) return line
    if (!isJson(line)) return asText
    return line.replace(JSON_STRING, (literal) => {
      let content: string
      try {
        content = JSON.parse(literal) as string
      } catch {
        return literal
      }
      const redacted = inLiteral.redact(content)
      return redacted === content ? literal : JSON.stringify(redacted)
    })
  }).join('\n')
}

function isJson(line: string): boolean {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

function redactNames(text: string): string {
  ASSIGNMENT.lastIndex = 0
  let clean = ''
  let cursor = 0
  for (let match = ASSIGNMENT.exec(text); match !== null; match = ASSIGNMENT.exec(text)) {
    const name = match[1]
    clean += text.slice(cursor, match.index)
    cursor = ASSIGNMENT.lastIndex
    // An assignment whose name says nothing is only stepped over: its value is scanned from its first character.
    VALUE.lastIndex = cursor
    const found = VALUE.exec(text)
    if (isSecretName(name) && found !== null) {
      clean += `${name}=${REDACTED}`
      cursor = VALUE.lastIndex
      ASSIGNMENT.lastIndex = cursor
    } else {
      clean += match[0]
    }
  }
  return clean + text.slice(cursor)
}
