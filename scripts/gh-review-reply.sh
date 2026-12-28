#!/usr/bin/env bash
# Post a reply to a GitHub pull-request review thread, reading the body from a FILE (or stdin).
#
# Why a file and never an inline argument: review replies in this repo are Bulgarian prose
# containing „typographic quotes", parentheses, backticks and em-dashes. Inlining that text into a
# double-quoted shell argument terminates the string on the first ASCII " and the remainder is
# parsed as shell — a real headless run lost its clean transcript to exactly that
# (syntax error near unexpected token `)').
#
# A reply never resolves the thread: that is a separate call with --resolve.
#
# Usage:
#   scripts/gh-review-reply.sh <thread-id> <body-file>
#   scripts/gh-review-reply.sh <thread-id> -        # body on stdin
#   scripts/gh-review-reply.sh --resolve <thread-id>
set -euo pipefail

usage() {
  echo "usage: $0 <thread-id> <body-file|->" >&2
  echo "       $0 --resolve <thread-id>" >&2
  exit 2
}

[ $# -eq 2 ] || usage

if [ "$1" = "--resolve" ]; then
  [ -n "$2" ] || usage
  gh api graphql \
    -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' \
    -f id="$2"
  echo "RESOLVED $2"
  exit 0
fi

# No other option exists, and no thread id starts with a dash.
case "$1" in '' | -*) usage ;; esac
thread_id="$1"
body_file="$2"

if [ "$body_file" = "-" ]; then
  body_file="$(mktemp)"
  trap 'rm -f "$body_file"' EXIT
  cat > "$body_file"
elif [ ! -f "$body_file" ] || [ ! -r "$body_file" ]; then
  # A regular file only: a pipe such as <(…) would be used up by the check below. That is what - is for.
  echo "HALT: body file not readable: $body_file" >&2
  exit 1
fi

# Node, not grep: [:space:] leaves out U+00A0 and depends on the locale. Invisible characters count as blank.
if ! node -e 'process.exit(/[^\s\p{Cc}\p{Cf}]/u.test(fs.readFileSync(0, "utf8")) ? 0 : 1)' < "$body_file"; then
  echo "HALT: body is empty or only whitespace: $2" >&2
  exit 1
fi

gh api graphql \
  -f query='mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id, body:$body}){comment{id}}}' \
  -f id="$thread_id" \
  -F body=@"$body_file"
echo "REPLIED $thread_id"
