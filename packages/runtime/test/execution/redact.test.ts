import { describe, expect, it } from "@effect/vitest"
import { LinkedSecrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"

describe("redactor", () => {
  const redact = redactor(new Set(["secret01", 'tok"en\\9']))

  it("replaces a secret of at least 8 code points wherever it appears in text that holds JSON, property names included", () => {
    expect(redact('{"secret01_extra": "the secret01", "secret01": ["tok\\"en\\\\9"]}')).toBe(
      '{"[redacted]_extra": "the [redacted]", "[redacted]": ["[redacted]"]}',
    )
  })

  it("replaces a secret as written and once JSON-escaped, the longer secret first", () => {
    expect(redact('the secret01 of tok"en\\9 and tok\\"en\\\\9')).toBe("the [redacted] of [redacted] and [redacted]")
    expect(redactor(new Set(["token_12", "token_1234"]))("token_12345")).toBe("[redacted]5")
  })

  it("masks a long run of self-overlapping matches without swallowing the unmatched suffix", () => {
    const repeated = "ab".repeat(32_768)
    expect(redactor(new Set([repeated]))(`left ${repeated}${repeated}a right`)).toBe("left [redacted]a right")
  })

  it("rule 21: enforces the 8 Unicode code-point non-whitespace floor", () => {
    // 7 ASCII code points: below floor. 8 ASCII code points: at floor.
    const floor = redactor(new Set(["1234567", "12345678"]))
    expect(floor("short=1234567 long=12345678")).toBe("short=1234567 long=[redacted]")

    // 4 emoji = 8 UTF-16 code units but only 4 Unicode code points -> NOT redacted.
    // 7 code points containing a surrogate pair = 8 UTF-16 code units -> NOT redacted.
    // 8 code points containing a surrogate pair -> redacted.
    const unicode = redactor(new Set(["😀😀😀😀", "abcdef😀", "abcdefg😀", "😀😀😀😀😀😀😀😀"]))
    expect(unicode("four=😀😀😀😀 seven=abcdef😀 eight=abcdefg😀 emoji8=😀😀😀😀😀😀😀😀")).toBe(
      "four=😀😀😀😀 seven=abcdef😀 eight=[redacted] emoji8=[redacted]",
    )

    // Whitespace-only strings of >= 8 code points are never redacted; mixed whitespace + non-whitespace >= 8 are.
    const spaces = redactor(new Set(["        ", "\t\n  \r   ", "\u00A0".repeat(8), "   abc  "]))
    expect(spaces(`a        b\t\n  \r   c${"\u00A0".repeat(8)}d   abc  e`)).toBe(
      `a        b\t\n  \r   c${"\u00A0".repeat(8)}d[redacted]e`,
    )

    // Eligibility is measured on the secret as stored, not on its longer JSON-escaped form.
    // 7 code points stored, 10 chars JSON-escaped
    const shortEscaped = redactor(new Set(['a"b"c"d']))
    expect(shortEscaped('raw a"b"c"d and escaped a\\"b\\"c\\"d')).toBe('raw a"b"c"d and escaped a\\"b\\"c\\"d')
  })

  it("rule 21: matches the sanitized spelling only when it differs and itself meets the 8-code-point floor", () => {
    // stored: 12 code points, sanitized: "password123" (11 code points)
    const bidi = "pass\u202Eword123"
    // stored: 12 code points, sanitized: "line1\nline2" (11 code points)
    const crlf = "line1\r\nline2"
    // stored: 10 code points, sanitized: "secret999" (9 code points)
    const ctrl = "sec\u0007ret999"
    // stored: 8 code points, sanitized: "abc" (3 code points)
    const collapsesShort = "abc\u202E\u202E\u202E\u202E\u202E"
    // stored: 8 code points, sanitized: "     " (whitespace-only)
    const collapsesBlank = "\u0007\u0007\u0007     "
    const clean = redactor(new Set([bidi, crlf, ctrl, collapsesShort, collapsesBlank]))

    expect(clean(`raw=${bidi} san=password123`)).toBe("raw=[redacted] san=[redacted]")
    expect(clean(`raw=${crlf} san=line1\nline2 json=${JSON.stringify("line1\nline2")}`)).toBe(
      'raw=[redacted] san=[redacted] json="[redacted]"',
    )
    expect(clean(`raw=${ctrl} san=secret999`)).toBe("raw=[redacted] san=[redacted]")

    // The literal stored secret IS redacted, while its too-short or whitespace-only sanitized spelling is NOT.
    expect(clean(`raw=${collapsesShort} prose=abc`)).toBe("raw=[redacted] prose=abc")
    expect(clean(`raw=${collapsesBlank} indent=     end`)).toBe("raw=[redacted] indent=     end")
  })

  it("tracks live Set additions, equal-size delete-then-add swaps, and clears", () => {
    const secrets = new Set(["alpha_secret"])
    const redact = redactor(secrets)
    expect(redact("a=alpha_secret b=beta_secret c=gamma_secret")).toBe("a=[redacted] b=beta_secret c=gamma_secret")

    secrets.add("beta_secret")
    expect(redact("a=alpha_secret b=beta_secret c=gamma_secret")).toBe("a=[redacted] b=[redacted] c=gamma_secret")

    secrets.delete("alpha_secret")
    secrets.add("gamma_secret")
    expect(redact("a=alpha_secret b=beta_secret c=gamma_secret")).toBe("a=alpha_secret b=[redacted] c=[redacted]")

    secrets.clear()
    expect(redact("a=alpha_secret b=beta_secret c=gamma_secret")).toBe("a=alpha_secret b=beta_secret c=gamma_secret")
  })

  it("tracks LinkedSecrets updates through both the link and its backing sets", () => {
    const backingA = new Set(["backing_a1"])
    const backingB = new Set(["backing_b1"])
    const linked = new LinkedSecrets(backingA, backingB)
    const redact = redactor(linked)
    expect(redact("backing_a1 backing_b1")).toBe("[redacted] [redacted]")

    linked.add("linked_c1")
    expect(linked.size).toBe(3)
    expect(redact("backing_a1 backing_b1 linked_c1")).toBe("[redacted] [redacted] [redacted]")

    linked.delete("backing_a1")
    linked.add("linked_d1")
    expect(linked.size).toBe(3)
    expect(redact("backing_a1 backing_b1 linked_c1 linked_d1")).toBe("backing_a1 [redacted] [redacted] [redacted]")

    backingA.add("direct_a2")
    expect(linked.size).toBe(4)
    expect(redact("direct_a2")).toBe("[redacted]")

    backingA.delete("backing_b1")
    backingB.delete("backing_b1")
    backingB.add("direct_b2")
    expect(linked.size).toBe(4)
    expect(redact("backing_b1 direct_b2")).toBe("backing_b1 [redacted]")
  })

  it("redacts lone surrogates, boundary surrogate pairs, metacharacters, NUL bytes, and large secret sets", () => {
    const redactLone = redactor(new Set(["bad\uD800secret99"]))
    expect(redactLone("s=bad\uD800secret99")).toBe("s=[redacted]")
    expect(redactLone("plain unrelated text")).toBe("plain unrelated text")

    const redactSpecial = redactor(new Set(["123456789012345😀tail", "tok.*+?^$(){}|[]\\", "nul\u0000secret12"]))
    expect(redactSpecial("s=123456789012345😀tail")).toBe("s=[redacted]")
    expect(redactSpecial("s=tok.*+?^$(){}|[]\\")).toBe("s=[redacted]")
    expect(redactSpecial("s=nul\u0000secret12")).toBe("s=[redacted]")
    expect(redactSpecial("plain unrelated text")).toBe("plain unrelated text")

    const many = Array.from({ length: 450 }, (_, index) => `many_secret_${String(index).padStart(4, "0")}`)
    const redactMany = redactor(new Set(many))
    expect(redactMany(`first=${many[0]} mid=${many[225]} last=${many[449]}`)).toBe(
      "first=[redacted] mid=[redacted] last=[redacted]",
    )
    expect(redactMany("plain unrelated text")).toBe("plain unrelated text")
  })
})
