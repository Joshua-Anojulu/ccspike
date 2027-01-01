#!/usr/bin/env bash
# Fails if a transcript of Claude Code is committed. Transcripts contain real prompts and tab titles.
# CI runs it on every push, and test/privacy.test.ts on repositories that do have one.
set -euo pipefail

if git ls-files | grep -E '\.jsonl$'; then
  echo "::error::A .jsonl file is committed. Transcripts contain real prompts and tab titles."
  exit 1
fi

# A transcript under another name is still a transcript, and so is one inside a string. Its lines name a parent, a
# session, a title or a last line, and those of history.jsonl a prompt with the project it was for.
names='(parentUuid|sessionId|aiTitle|leafUuid|pastedContents)'
if git grep -lE -e '\\?"'"$names"'\\?" ?: ?(\\?"|null|\{)' -e '\\?"display\\?" ?: ?\\?".*\\?"project\\?" ?: ?\\?"'; then
  echo "::error::A file has the contents of a transcript."
  exit 1
fi
echo "ok, no transcripts in the tree"
