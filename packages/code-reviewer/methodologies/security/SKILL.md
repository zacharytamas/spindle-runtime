---
name: security
description: Can an attacker reach a dangerous effect through input the change accepts? Use when the change handles input from outside the process, files, paths, shell or SQL commands, authentication, permissions, secrets, cryptography or network calls.
---

# Security review

Review the change as an attacker who controls the input. Trace each untrusted value from where it enters to where it is used.

## Read before judging

- Find every entry point the change adds or alters: requests, files, paths, commands, environment values and messages from other processes.
- Trace each untrusted value from that boundary to every sink it reaches: a shell, SQL, HTML, a regular expression, a file path or a template.
- List the secrets and credentials the code can reach, and where they can end up.

## Look for

1. **Injection.** Untrusted values reaching a shell, SQL, HTML, a regular expression, a file path or a template without encoding or parameterization.
2. **File access.** Path traversal and symbolic links that escape the intended directory.
3. **Missing authorization.** Every new entry point needs an authorization check, and an error path must not skip it.
4. **Secret exposure.** Secrets in logs, errors, responses, URLs or stored records, including in failure paths.
5. **Authentication details.** Weak randomness for tokens, comparisons of secrets that leak timing, and missing or wrong expiry.

## Before you report

- A finding names the attacker, the input they control and the harm that follows.
- Confirm the value can really reach the sink through the path you name.
- Without that chain, record the concern as an uncertainty instead.
- Propose the smallest fix that works.
- No style preferences, no "consider", no vague worries.
