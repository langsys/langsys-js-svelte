#!/usr/bin/env bash

# Announces a released version in the Langsys Logs channel in Mattermost, posted as the `langsys` bot
# as the Langsys API posts its own notices, the way every Langsys SDK does (spec REL-1).
#
#   bash _dev_/announce-release.sh
#       publish.yml, after `npm publish` succeeded: reads the release from the event that started the
#       run ($GITHUB_EVENT_PATH), waits for npm to list the version, and posts it with the repository
#       secrets MATTERMOST_BASE_URL (the API root, ending in /api/v4), MATTERMOST_BOT_TOKEN and
#       MATTERMOST_BOT_CHANNEL_ID, from the environment.
#
#   bash _dev_/announce-release.sh --dry-run [vX.Y.Z]
#       reads that tag's release, or the latest, with `gh api` into a file of the event's shape
#       ({"release": …}; a tag with no release reads as one with empty notes), and prints the post a
#       release would make, between workflow-command stop markers, with the channel shown as its
#       secret's name. It is handed only whether each secret is set (HAS_<NAME>=true), says which are
#       missing, and posts nothing.
#
# The post is POST $MATTERMOST_BASE_URL/posts with {"channel_id": …, "message": …}; Mattermost answers
# 201. The message:
#   - "**langsys-js-svelte X.Y.Z** released", or "**langsys-js-svelte X.Y.Z** (pre-release) released"
#     when the version has a semver pre-release part (1.0.0-beta.1). The number alone decides, never
#     GitHub's pre-release flag or an npm dist-tag: a maintenance release of an older line is no
#     pre-release, and every app on that line installs it;
#   - on the next line, the npm page and https://github.com/<owner>/<repo>/releases/tag/<tag>;
#   - a blank line, and the release notes, last: carriage returns dropped, trailing whitespace
#     trimmed, cut at 3,000 code points with "…", and every @ followed by all, channel or here in any
#     case given a zero-width space after it, so the post never notifies the whole channel; the @ or
#     any of the word's letters may be an HTML character reference (&#64;channel, @&#99;hannel), which
#     Mattermost decodes before it looks for mentions. A code block or list the cut leaves open runs
#     to the end of the post, below the links, and nothing is appended to close it: whether a cut
#     leaves a block open depends on CommonMark's whole reading of list items, and a closing fence
#     where none is open opens a block. Empty notes add nothing, and the post ends at the links.
# The notes go from a file into jq and never through the environment or an argument: a release body
# can reach 125,000 characters, and Linux refuses one variable or one argument over 128 KiB. jq
# cleans and cuts them as code points, trimming by scanning back from the end; regular expressions
# see only the 3,000-code-point cut, since jq's slow sharply as their matches grow.
#
# Outside a dry run nothing fails the step, as the release is on npm by the time it runs: a missing
# secret or a refused post is a ::warning:: and the script exits 0. The token and the URL reach curl
# in files, never on its command line; no program the script runs is handed a secret in its
# environment but jq, which is handed the channel; no secret is printed, and curl's own messages,
# which can name the host, go nowhere. Every npm read has a 20 s timeout and no retries, and the wait
# for the version ends after NPM_WAIT_SECONDS (300); NPM_POLL_SECONDS (10) spaces the reads; the post
# has POST_TIMEOUT_SECONDS (30). The test shortens them, and points NPM_REGISTRY and
# NPM_FETCH_TIMEOUT_MS, or the base URL, at a server that never answers.

set -uo pipefail

NOTES_LIMIT=3000
SECRETS="MATTERMOST_BASE_URL MATTERMOST_BOT_TOKEN MATTERMOST_BOT_CHANNEL_ID"

# The secrets stay this shell's own variables, out of the environment of every program it runs: only
# jq, building the payload, is handed the channel. A value pasted with a newline or spaces around it is
# read without them.
export -n $SECRETS
for name in $SECRETS; do
    value=${!name:-}
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    printf -v "$name" '%s' "$value"
done
unset value

dry_run=
if [ "${1:-}" = "--dry-run" ]; then
    dry_run=1
    shift
fi

warning() {
    echo "::warning::$1"
}

give_up() {
    if [ -n "$dry_run" ]; then
        echo "$1" >&2
        exit 1
    fi
    warning "The release could not be posted to Langsys Logs: $1"
    exit 0
}

cd "$(dirname "$0")/.." || give_up "the repository could not be found"
package=$(jq -r .name package.json) || give_up "package.json could not be read"

# The secrets this run lacks, comma-separated; empty when it has all three. A dry run is handed only
# HAS_<NAME>=true for each secret that is set.
missing_secrets() {
    local name has missing=
    for name in $SECRETS; do
        has=HAS_$name
        if [ -n "${!name:-}" ] || { [ -n "$dry_run" ] && [ "${!has:-}" = true ]; }; then
            continue
        fi
        missing="$missing, $name"
    done
    echo "${missing#, }"
}

# The post, from a release event file on stdin ({"release": {tag_name, body}}). The channel reaches
# jq in its environment, which only the user running it can read, never on its command line.
payload() {
    MATTERMOST_BOT_CHANNEL_ID=${MATTERMOST_BOT_CHANNEL_ID:-} \
        jq -c --arg package "$package" --arg repo "$repo" --argjson limit "$NOTES_LIMIT" '
        def blank: . == 32 or . == 9 or . == 10 or . == 11 or . == 12;
        def rtrim: (first(range(length - 1; -1; -1) as $i | select(.[$i] | blank | not) | $i) // -1) as $last
            | .[0:$last + 1];
        # An @ followed by all, channel or here, matched without regard to case: the @ and every letter
        # either as itself or as a character reference (&#64;, &#x40;, &commat;; &#99;), which
        # Mattermost decodes before it looks for mentions.
        def hex: [(. / 16 | floor), (. % 16)] | map("0123456789abcdef"[.:. + 1]) | add;
        def letter: explode[0] as $c | [$c, $c - 32]
            | "(?:\([$c] | implode)" + (map("|&#0*\(.);|&#x0*\(hex);") | add) + ")";
        def mention: "(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<word>"
            + (["all", "channel", "here"] | map(split("") | map(letter) | add) | join("|")) + ")";
        .release
        | (.tag_name | if type == "string" then . else error("no tag") end) as $tag
        | ($tag | ltrimstr("v")) as $version
        | ((.body // "")
            | explode | map(select(. != 13)) | rtrim
            | if length > $limit then .[0:$limit] | rtrim | implode + "…" else implode end
            | gsub(mention; "\(.at)\u200b\(.word)"; "i")) as $notes
        | {channel_id: ($ENV.MATTERMOST_BOT_CHANNEL_ID // ""),
           message: ("**\($package) \($version)**"
            + (if $version | test("^[0-9]+\\.[0-9]+\\.[0-9]+-") then " (pre-release)" else "" end)
            + " released"
            + "\n[npm](https://www.npmjs.com/package/\($package)/v/\($version))"
            + " · [Release notes](https://github.com/\($repo)/releases/tag/\($tag))"
            + (if $notes == "" then "" else "\n\n" + $notes end))}'
}

if [ -n "$dry_run" ]; then
    repo=${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)}
    [ -n "$repo" ] || give_up "the repository's GitHub name could not be found"
    event=$(mktemp) || give_up "no temporary file"
    trap 'rm -f "$event" "$event.release"' EXIT
    if [ -n "${1:-}" ]; then which="tags/$1"; else which=latest; fi
    if gh api "repos/$repo/releases/$which" >"$event.release" 2>/dev/null; then
        jq '{release: .}' "$event.release" >"$event" || give_up "the release could not be read"
    elif [ -n "${1:-}" ] && gh api "repos/$repo/git/ref/tags/$1" >/dev/null 2>&1; then
        jq -n --arg tag "$1" '{release: {tag_name: $tag, body: ""}}' >"$event"
    else
        give_up "no release ${1:-at all} in $repo"
    fi
    missing=$(missing_secrets)
    if [ -z "$missing" ]; then
        echo "The Mattermost secrets are available to this run."
    else
        echo "The Mattermost secrets are not all available to this run; missing: $missing."
    fi
    # The notes are the release author's text: between these markers no line of them is run as a
    # workflow command.
    token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    echo "::stop-commands::$token"
    payload <"$event" | jq '.channel_id = "<MATTERMOST_BOT_CHANNEL_ID>"'
    built=$?
    echo "::$token::"
    exit "$built"
fi

missing=$(missing_secrets)
[ -z "$missing" ] || give_up "the Mattermost secrets are not all available to this run; missing: $missing"
[ -n "${GITHUB_EVENT_PATH:-}" ] && [ -r "$GITHUB_EVENT_PATH" ] || give_up "no release event to read"
repo=${GITHUB_REPOSITORY:-}
[ -n "$repo" ] || give_up "GITHUB_REPOSITORY is not set"
version=$(jq -r '.release.tag_name | ltrimstr("v")' "$GITHUB_EVENT_PATH") || give_up "its release event could not be read"

# npm can take a minute to list a version it has accepted, and the post links to it. Each read is
# bounded, without the user config: setup-node's holds the publish's credentials, which a read has
# no use for.
wait=${NPM_WAIT_SECONDS:-300}
deadline=$(($(date +%s) + wait))
until [ "$(NPM_CONFIG_USERCONFIG=/dev/null npm view "$package@$version" version --prefer-online \
    --fetch-retries=0 --fetch-timeout="${NPM_FETCH_TIMEOUT_MS:-20000}" \
    --registry="${NPM_REGISTRY:-https://registry.npmjs.org/}" 2>/dev/null)" = "$version" ]; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
        warning "npm did not list $package@$version within $wait seconds of the publish; announcing it anyway"
        break
    fi
    sleep "${NPM_POLL_SECONDS:-10}"
done

body=$(payload <"$GITHUB_EVENT_PATH") || give_up "its message could not be built"

# The token reaches curl as a header and the URL, which names the host, as a config file line (its
# backslashes and quotes escaped, as curl's config syntax wants), each read from a builtin's output, so
# neither is on its command line.
url=${MATTERMOST_BASE_URL%/}/posts
url=${url//\\/\\\\}
url=${url//\"/\\\"}
status=$(printf '%s' "$body" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time "${POST_TIMEOUT_SECONDS:-30}" -X POST \
        -H 'Content-Type: application/json' \
        -H @<(printf 'Authorization: Bearer %s\n' "$MATTERMOST_BOT_TOKEN") \
        -K <(printf 'url = "%s"\n' "$url") \
        --data-binary @- 2>/dev/null)

case "$status" in
    2??) ;;
    *) give_up "Mattermost answered HTTP ${status:-000}" ;;
esac

echo "Posted $package $version to Langsys Logs."
