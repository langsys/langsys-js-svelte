#!/usr/bin/env bash

# Announces a released version in the Langsys Logs channel in Mattermost, posted as the `langsys` bot
# as the Langsys API posts its own notices, the way every Langsys SDK does (spec REL-1).
#
#   bash _dev_/announce-release.sh vX.Y.Z
#       publish.yml, once the version is published and its GitHub release made: reads that release
#       with `gh api` into a file of a release event's shape ({"release": …}; a tag with no release
#       reads as one with empty notes), waits for npm to list the version, and posts it with the
#       repository secrets MATTERMOST_BASE_URL (the API root, ending in /api/v4), MATTERMOST_BOT_TOKEN
#       and MATTERMOST_BOT_CHANNEL_ID, from the environment.
#
#   bash _dev_/announce-release.sh --failed JOB [vX.Y.Z]
#       publish.yml, when a release run failed: posts the failure notice below, the run being
#       $GITHUB_RUN_ID and the commit $GITHUB_SHA.
#
#   bash _dev_/announce-release.sh --dry-run [--failed JOB] [vX.Y.Z]
#       reads that tag's release, or the latest, the same way, and prints the post a release would
#       make, or the failure notice, between workflow-command stop markers, with the channel shown as
#       its secret's name. It is handed only whether each secret is set (HAS_<NAME>=true), says which
#       are missing, and posts nothing.
#
# The post is POST $MATTERMOST_BASE_URL/posts with {"channel_id": …, "message": …}; Mattermost answers
# 201. Both messages take the Langsys API's deploy notice layout (spec REL-1): a level-5 heading, then
# one code-labelled line per fact. A release's message:
#   - "##### langsys-js-svelte - :rocket: Release vX.Y.Z successful";
#   - "`Version` X.Y.Z", "`Commit` <the tag's commit, 7 characters>", "`Registry` [npm](<the version on
#     npm>)", "`Release notes` [GitHub](https://github.com/<owner>/<repo>/releases/tag/<tag>)" and
#     "`Duration` <seconds since the run started>s", each on its own line; Commit is left out when the
#     tag's commit cannot be read, and Duration outside a run or when the run cannot be read (it is
#     read with gh, which the job's `actions: read` permits);
#   - a blank line, "**Changes:**", and the release notes, last: carriage returns dropped, trailing whitespace
#     trimmed, cut at 3,000 code points with "…", and every @ followed by all, channel or here in any
#     case given a zero-width space after it, so the post never notifies the whole channel; the @ or
#     any of the word's letters may be an HTML character reference (&#64;channel, @&#99;hannel), which
#     Mattermost decodes before it looks for mentions. A code block or list the cut leaves open runs
#     to the end of the post, below the links, and nothing is appended to close it: whether a cut
#     leaves a block open depends on CommonMark's whole reading of list items, and a closing fence
#     where none is open opens a block. Empty notes leave out the Changes section.
# A failed release's message: "##### langsys-js-svelte - :rotating_light: Release vX.Y.Z failed"
# ("Release failed" before the run had its version), then "`Version` X.Y.Z" once known, "`Commit`",
# "`Failed at` JOB", "`Run` [<run id>](https://github.com/<owner>/<repo>/actions/runs/<run id>)" and
# "`Duration`".
# The notes go from a file into jq and never through the environment or an argument: a release body
# can reach 125,000 characters, and Linux refuses one variable or one argument over 128 KiB. jq
# cleans and cuts them as code points, trimming by scanning back from the end; regular expressions
# see only the 3,000-code-point cut, since jq's slow sharply as their matches grow.
#
# Outside a dry run nothing fails the step, as the release is on npm by the time it runs, or has failed: a missing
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
failed=
if [ "${1:-}" = "--failed" ]; then
    failed=${2:-}
    shift 2 2>/dev/null || shift
fi

warning() {
    echo "::warning::$1"
}

give_up() {
    if [ -n "$dry_run" ]; then
        echo "$1" >&2
        exit 1
    fi
    if [ -n "$failed" ]; then
        warning "The failed release could not be reported in Langsys Logs: $1"
    else
        warning "The release could not be posted to Langsys Logs: $1"
    fi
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
        jq -c --arg package "$package" --arg repo "$repo" --argjson limit "$NOTES_LIMIT" \
        --arg commit "$commit" --arg duration "$duration" '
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
           message: (([
                "##### \($package) - :rocket: Release v\($version) successful",
                "`Version` \($version)",
                (if $commit == "" then empty else "`Commit` \($commit)" end),
                "`Registry` [npm](https://www.npmjs.com/package/\($package)/v/\($version))",
                "`Release notes` [GitHub](https://github.com/\($repo)/releases/tag/\($tag))",
                (if $duration == "" then empty else "`Duration` \($duration)s" end)
            ] | join("\n")) + (if $notes == "" then "" else "\n\n**Changes:**\n" + $notes end))}'
}

# The failure notice: the package, the version once the run had one, and the run's page with the job
# that failed. The run id is a placeholder in a dry run outside Actions.
failure_payload() {
    MATTERMOST_BOT_CHANNEL_ID=${MATTERMOST_BOT_CHANNEL_ID:-} \
        jq -nc --arg package "$package" --arg repo "$repo" --arg run "${GITHUB_RUN_ID:-<GITHUB_RUN_ID>}" \
        --arg job "$failed" --arg tag "${1:-}" --arg commit "$(printf %.7s "${GITHUB_SHA:-}")" --arg duration "$duration" '
        ($tag | ltrimstr("v")) as $version
        | {channel_id: ($ENV.MATTERMOST_BOT_CHANNEL_ID // ""),
           message: [
                "##### \($package) - :rotating_light: Release \(if $version == "" then "" else "v" + $version + " " end)failed",
                (if $version == "" then empty else "`Version` \($version)" end),
                (if $commit == "" then empty else "`Commit` \($commit)" end),
                "`Failed at` \($job)",
                "`Run` [\($run)](https://github.com/\($repo)/actions/runs/\($run))",
                (if $duration == "" then empty else "`Duration` \($duration)s" end)
            ] | join("\n")}'
}

# A dry run: the payload on stdin, printed between markers under which no line of it, the release
# author's text, is run as a workflow command.
show() {
    local missing token built
    missing=$(missing_secrets)
    if [ -z "$missing" ]; then
        echo "The Mattermost secrets are available to this run."
    else
        echo "The Mattermost secrets are not all available to this run; missing: $missing."
    fi
    token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    echo "::stop-commands::$token"
    jq '.channel_id = "<MATTERMOST_BOT_CHANNEL_ID>"'
    built=$?
    echo "::$token::"
    return "$built"
}

# The post. The token reaches curl as a header and the URL, which names the host, as a config file line
# (its backslashes and quotes escaped, as curl's config syntax wants), each read from a builtin's
# output, so neither is on its command line.
send() {
    local url status
    url=${MATTERMOST_BASE_URL%/}/posts
    url=${url//\\/\\\\}
    url=${url//\"/\\\"}
    status=$(printf '%s' "$1" |
        curl -sS -o /dev/null -w '%{http_code}' --max-time "${POST_TIMEOUT_SECONDS:-30}" -X POST \
            -H 'Content-Type: application/json' \
            -H @<(printf 'Authorization: Bearer %s\n' "$MATTERMOST_BOT_TOKEN") \
            -K <(printf 'url = "%s"\n' "$url") \
            --data-binary @- 2>/dev/null)
    case "$status" in
        2??) ;;
        *) give_up "Mattermost answered HTTP ${status:-000}" ;;
    esac
}

if [ -z "$dry_run" ]; then
    missing=$(missing_secrets)
    [ -z "$missing" ] || give_up "the Mattermost secrets are not all available to this run; missing: $missing"
    if [ -n "$failed" ]; then
        [ -n "${GITHUB_RUN_ID:-}" ] || give_up "no run to link to"
    else
        [ -n "${1:-}" ] || give_up "no release tag was given"
    fi
fi

repo=${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)}
[ -n "$repo" ] || give_up "the repository's GitHub name could not be found"

# Seconds since this run started, read from the Actions API just before posting, as the API's deploy
# notice gives its duration. Empty outside a run, in a dry run (whose own run is not the release's),
# or when the run cannot be read, and the line is then left out.
duration=
read_duration() {
    [ -n "${GITHUB_RUN_ID:-}" ] && [ -z "$dry_run" ] || return 0
    duration=$(gh api "repos/$repo/actions/runs/$GITHUB_RUN_ID" \
        --jq '(now - (.run_started_at | fromdateiso8601)) | floor' 2>/dev/null) || duration=
    [[ "$duration" =~ ^[0-9]+$ ]] || duration=
}

if [ -n "$failed" ]; then
    read_duration
    body=$(failure_payload "${1:-}") || give_up "its message could not be built"
    if [ -n "$dry_run" ]; then
        show <<<"$body"
        exit
    fi
    send "$body"
    echo "Reported the failed release of $package in Langsys Logs."
    exit 0
fi

# The release, read as the event of a published release holds it, so both runs read release.tag_name
# and release.body the same way.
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

# The commit the tag names, as the deploy notice names the commit it deployed.
commit=$(gh api "repos/$repo/commits/$(jq -r .release.tag_name "$event")" --jq .sha 2>/dev/null) || commit=
[[ "$commit" =~ ^[0-9a-f]{7,40}$ ]] && commit=${commit:0:7} || commit=

if [ -n "$dry_run" ]; then
    payload <"$event" | show
    exit
fi

version=$(jq -r '.release.tag_name | ltrimstr("v")' "$event") || give_up "the release could not be read"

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

read_duration
body=$(payload <"$event") || give_up "its message could not be built"
send "$body"
echo "Posted $package $version to Langsys Logs."
