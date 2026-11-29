# Antigravity 1.5.20 input truncation (2026-11-29)

In 54 fresh ACP sessions on Linux x64, agy returned `end_turn` and issued no
truncation warning. In 18 of those sessions, the main inference request
had already lost part of the user's text. The other 36 retained the full
user text, including 21 in which agy clipped only trailing metadata.
[Measurements for all 54 sessions](agy-1.5.20-input-size.json)

## Where the input goes

The probe launched the official agy 1.5.20 binary with an isolated home,
selected `gemini-3.8-flash` after ACP `session/new`, and sent a single
text block directly via `session/prompt`. A loopback Gemini HTTP provider
captured the request bodies and returned a fixed `OK`. Each input included
distinct ASCII markers at its start and end. The probe compared the
submitted UTF-8 bytes with the decoded text in the main inference request.
A separate title-generation request retained the entire input in every case.
The published JSON contains sizes and outcomes only.

| Submitted bytes | English prose retained | Random Base64 retained | CJK and emoji retained |
| ---: | ---: | ---: | ---: |
| 185,000 | 185,000 | 185,000 | 185,000 |
| 192,000 | 191,985 | 191,985 | 191,985 |
| 200,000 | 191,985 | 191,985 | 191,984 |
| 250,000 | 191,985 | 191,985 | 191,984 |
| 500,000 | 191,985 | 191,985 | 191,984 |

## Two boundaries in the same request

In this first-turn fixture, agy placed 15 bytes before the user text
(`<USER_REQUEST>` and a newline) and 400 bytes after it, including time
and model-selection metadata. Once that part exceeded 192,000 UTF-8 bytes,
agy kept the prefix up to the last complete character that fit and appended
a newline and `<truncated N bytes>`. The marker counts omitted bytes from
the wrapped part and is visible in the provider body.

Bisection on prose located both transitions. Separate probes with prose,
random Base64, multibyte text and repeated ASCII confirmed every adjacent pair.

| Submitted bytes | Main inference request |
| ---: | --- |
| 191,585 | Entire wrapped part intact at exactly 192,000 bytes. |
| 191,586 | Entire user text intact. The first truncation marker reports one byte of trailing metadata omitted. |
| 191,985 | Entire user text intact. All 400 bytes after it are omitted. |
| 191,986 | Final user byte and all 400 trailing bytes omitted. ACP still reports `end_turn`. |

The boundary tracked UTF-8 bytes across these inputs. The provider used
synthetic responses, so this measures native request construction, independent
of a real model's token budget. OAR keeps its 185,000-byte guard, leaving
6,585 bytes of headroom below the intact wrapped-part boundary in this
request shape. The [1.5.6 experiment](../antigravity-input-size-2026-11-12/README.md)
established the earlier guard using code words in model replies.
