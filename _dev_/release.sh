#!/usr/bin/env bash

# Releases langsys-js-svelte on every push to main, from .github/workflows/publish.yml, with the version,
# tag and summary the Langsys API's deploy gives its own releases (deploy-server.sh in langsys, Steps
# 2, 18 and 19), the way every Langsys SDK is released (spec REL-2). It reads the git repository and
# the package.json of the directory it runs in.
#
#   bash _dev_/release.sh plan [--pull-request]
#       What HEAD releases, as name=value lines on stdout, and appended to $GITHUB_OUTPUT when set:
#       release (yes or no), version, tag, notify (yes or no) and summary, the file the release's
#       notes are written to ($RELEASE_SUMMARY, or release-summary.md in $RUNNER_TEMP). Then the
#       notes, between workflow-command stop markers, since they are a pull request's text. With
#       --pull-request, the pull request in $GITHUB_EVENT_PATH stands in for HEAD's message, as
#       its title and description, the message its merge will have: a dry run before the merge.
#       Fails before anything is published for a version marker it does not know, two different
#       named versions, a version not above the last or above every version npm lists, a last
#       version's tag on a line HEAD does not hold, and a HEAD that names no version before the
#       first release this script makes.
#
#   bash _dev_/release.sh held
#       Whether HEAD's markers withhold its release ([bump:none]), as held=yes or held=no: a failed
#       run posts its failure notice only for a merge that was to release.
#
#   bash _dev_/release.sh stamp X.Y.Z
#       Writes the version into package.json and skill/SKILL.md's frontmatter, for the build: the
#       version lives in its tag alone, and nothing is committed to main.
#
#   bash _dev_/release.sh publish X.Y.Z SUMMARY_FILE
#       `npm publish --provenance`, then the tag vX.Y.Z on HEAD with its GitHub release, whose notes
#       are the summary. A HEAD that already carries the tag is a re-run: it publishes nothing npm
#       already lists, and makes the release only if the tag has none. Elsewhere npm refuses a
#       version it lists, and no tag is made.
#
# The markers. A marker counts only on a directive line, a line of nothing but [...] markers and
# whitespace, read without carriage returns, so a marker named in a sentence is never read. The
# version markers are [version:X.Y.Z] (three numbers in digits, none starting with 0 unless it is 0)
# and [bump:major|minor|patch|none]; any other [version:...] or [bump:...] on a line read for the
# version fails the run, and so do two different [version:X.Y.Z]. HEAD's directive lines
# decide; only when they hold no version marker do those of every commit since the last version tag,
# [bump:none] taken out of them, since only HEAD withholds a release. The first found of
# [version:X.Y.Z], [bump:none], [bump:major], [bump:minor] and [bump:patch] decides; none gives a
# patch.
#
# The version. The last version is the highest vX.Y.Z tag in the repository (tags such as
# v-last-svelte4-compat are not versions). When an untagged HEAD does not reach it, a later merge was
# released first: if the tagged commit descends from HEAD, that release holds HEAD's changes and
# nothing is released; otherwise the run fails. Until the last version's tag is on a commit holding
# this script, which is until the first release it makes, every HEAD carries [version:X.Y.Z] or
# [bump:none]: main may hold changes past the last tag, and a first version is chosen, never computed.
# A HEAD that already carries a vX.Y.Z tag is released as that version whatever its markers say,
# without these checks, so its run can be re-run.
#
# The summary: with [deploy_summary] on a directive line of HEAD, HEAD's body without its directive
# lines, which is the pull request's description; otherwise, or when that leaves nothing, the
# subjects of the commits since the last version tag, newest first, as a "- <subject>" list of at
# most 15, without merge commits, subjects starting "Release v", "[bump:" or "[version:", or commits
# with [skip changelog] on a directive line. [skip notification] on a directive line of HEAD, without
# [notify] beside it, leaves the release unannounced.

set -uo pipefail

VERSION_TAG='^v[0-9]+\.[0-9]+\.[0-9]+$'
DIRECTIVE='^[[:space:]]*(\[[^]]+\][[:space:]]*)+$'
# [version:X.Y.Z]: three numbers in digits, none starting with 0 unless it is 0.
VERSION_MARKER='\[version:(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\]'

fail() {
    echo "::error::$1"
    exit 1
}

# Lines made up solely of [...] markers: deploy-server.sh's _directive_lines.
directive_lines() {
    printf '%s\n' "$1" | grep -E "$DIRECTIVE"
}

# The first marker found, in deploy-server.sh's order (_bump_marker): explicit:X.Y.Z, none, major,
# minor, patch, or nothing.
bump_marker() {
    local explicit
    explicit=$(grep -oE '\[version:[0-9]+\.[0-9]+\.[0-9]+\]' <<<"$1" | sed -n 1p | sed -E 's/\[version:(.*)\]/\1/')
    if [ -n "$explicit" ]; then
        echo "explicit:$explicit"
        return
    fi
    local word
    for word in none major minor patch; do
        if grep -qF "[bump:$word]" <<<"$1"; then
            echo "$word"
            return
        fi
    done
}

# Every [version:...] or [bump:...] in the directive lines $1 that is no version marker, each once:
# found in any letter case and with any spaces inside its brackets, and known only as written.
unknown_markers() {
    grep -oiE '\[[[:space:]]*(version|bump)[[:space:]]*:[^]]*\]' <<<"$1" |
        grep -vxE "$VERSION_MARKER|\\[bump:(major|minor|patch|none)\\]" | awk '!seen[$0]++' | paste -sd ' ' -
}

# The vX.Y.Z tags git lists with these options, highest first.
version_tags() {
    git tag "$@" --sort=-version:refname | grep -E "$VERSION_TAG"
}

# Whether version $1 (X.Y.Z) is above version $2, which may carry a pre-release part (1.0.0-beta.1,
# below 1.0.0) or build metadata.
above() {
    local IFS=. i core=${2%%[-+]*}
    local -a a b
    read -r -a a <<<"$1"
    read -r -a b <<<"$core"
    for i in 0 1 2; do
        if ((10#${a[i]} != 10#${b[i]})); then
            ((10#${a[i]} > 10#${b[i]}))
            return
        fi
    done
    [[ $2 == *-* && ${2%%+*} == "$core"-* ]]
}

bumped() {
    local IFS=.
    local -a v
    read -r -a v <<<"$1"
    case $2 in
        major) echo "$((10#${v[0]} + 1)).0.0" ;;
        minor) echo "$((10#${v[0]})).$((10#${v[1]} + 1)).0" ;;
        *) echo "$((10#${v[0]})).$((10#${v[1]})).$((10#${v[2]} + 1))" ;;
    esac
}

output() {
    printf '%s=%s\n' "$1" "$2"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
        printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
    fi
}

# HEAD's message, without carriage returns. It returns its failure rather than failing, since it runs
# in a command substitution, where a fail would end only the subshell; each caller says what it means.
head_message() {
    local message
    message=$(git log -1 --format=%B HEAD) || return 1
    printf '%s' "${message//$'\r'/}"
}

# The versions npm lists for the package, one a line; none for a package npm does not know yet.
# Fails, printing nothing, when npm cannot be read.
npm_versions() {
    local package=$1 listed errors status
    errors=$(mktemp) || return 1
    listed=$(NPM_CONFIG_USERCONFIG=/dev/null npm view "$package" versions --json --prefer-online \
        --fetch-retries=0 --fetch-timeout=20000 2>"$errors")
    status=$?
    if [ "$status" -eq 0 ]; then
        rm -f "$errors"
        jq -r 'if type == "array" then .[] else . end' <<<"$listed"
    else
        grep -q E404 "$errors"
        status=$?
        rm -f "$errors"
        return "$status"
    fi
}

# The subjects of the commits in the range $1, newest first, for the summary.
subjects() {
    local count=0 record subject
    while [ "$count" -lt 15 ] && IFS= read -r -d '' record; do
        subject=${record%%$'\x1f'*}
        subject=${subject//$'\r'/}
        record=${record#*$'\x1f'}
        if directive_lines "${record//$'\r'/}" | grep -qF '[skip changelog]'; then
            continue
        fi
        case $subject in
            'Release v'* | '[bump:'* | '[version:'*) continue ;;
        esac
        printf -- '- %s\n' "$subject"
        count=$((count + 1))
    done < <(git log --no-merges -z --format='%s%x1f%B' "$1")
}

plan() {
    local message package
    git rev-parse -q --verify HEAD >/dev/null || fail "no commit to release"
    package=$(jq -r .name package.json) || fail "package.json could not be read"
    if [ "${1:-}" = "--pull-request" ]; then
        message=$(jq -r '.pull_request | .title + "\n\n" + (.body // "")' "${GITHUB_EVENT_PATH:-}") ||
            fail "the pull request could not be read from the event"
        message=${message//$'\r'/}
    else
        message=$(head_message) || fail "HEAD's message could not be read"
    fi
    local head_directives
    head_directives=$(directive_lines "$message")

    local head_tag last_tag range version release=yes why summary=
    head_tag=$(version_tags --points-at HEAD | sed -n 1p)
    if [ -n "$head_tag" ]; then
        version=${head_tag#v}
        why="HEAD already carries $head_tag: a re-run"
        last_tag=$(version_tags --merged HEAD --no-contains HEAD | sed -n 1p)
    else
        last_tag=$(version_tags | sed -n 1p)
        if [ -n "$last_tag" ] && ! git merge-base --is-ancestor "$last_tag" HEAD; then
            git merge-base --is-ancestor HEAD "$last_tag" ||
                fail "the last version's tag, $last_tag, is on a commit HEAD neither holds nor leads to"
            release=no
            why="$last_tag, on a later commit, already holds HEAD's changes"
        fi
    fi
    if [ -n "$last_tag" ]; then range="$last_tag..HEAD"; else range=HEAD; fi
    local last=${last_tag#v}

    if [ -z "$head_tag" ] && [ "$release" = yes ]; then
        local read_lines=$head_directives bump unknown
        bump=$(bump_marker "$head_directives")
        if [ -z "$bump" ]; then
            read_lines=$(printf '%s\n%s' "$head_directives" "$(directive_lines "$(git log --format=%B "$range" | tr -d '\r')")")
            bump=$(bump_marker "$(sed 's/\[bump:none\]//g' <<<"$read_lines")")
        fi
        unknown=$(unknown_markers "$read_lines")
        [ -z "$unknown" ] || fail "$unknown is no version marker: the markers are [version:X.Y.Z] and [bump:major|minor|patch|none]"
        local named
        named=$(grep -oE '\[version:[^]]*\]' <<<"$read_lines" | awk '!seen[$0]++' | paste -sd ' ' -)
        [[ $named != *" "* ]] || fail "$named name different versions: a release has one"
        # Until a version is released on a push to main, which a tag on a commit holding this script
        # shows, every push's HEAD names its version or holds the release: main may hold changes past
        # the last tag that a computed patch would hand to every app on the line, and a first version
        # is chosen, never computed.
        if [ -z "$last_tag" ] || ! git cat-file -e "$last_tag^{commit}:_dev_/release.sh" 2>/dev/null; then
            case $(bump_marker "$head_directives") in
                explicit:* | none) ;;
                *)
                    [ -n "$last_tag" ] || fail "a first release is named with [version:X.Y.Z] on HEAD, or held with [bump:none]"
                    fail "until a version is released on a push to main, HEAD carries [version:X.Y.Z], or [bump:none] to hold the release: $last_tag was not, and main may hold changes past it"
                    ;;
            esac
        fi
        bump=${bump:-patch}
        case $bump in
            none)
                release=no
                why="[bump:none] on HEAD"
                ;;
            explicit:*)
                version=${bump#explicit:}
                why="[version:$version]"
                ;;
            *)
                version=$(bumped "$last" "$bump")
                why="a $bump bump of $last_tag"
                ;;
        esac
        if [ "$release" = yes ]; then
            [ -z "$last" ] || above "$version" "$last" || fail "$version is not above the last version, $last"
            local listed versions
            versions=$(npm_versions "$package") || fail "npm's versions of $package could not be read"
            while IFS= read -r listed; do
                [ -z "$listed" ] || above "$version" "$listed" || fail "$version is not above $listed, which npm lists"
            done <<<"$versions"
        fi
    fi

    local notify=yes
    if [ "$release" = no ] || { grep -qF '[skip notification]' <<<"$head_directives" && ! grep -qF '[notify]' <<<"$head_directives"; }; then
        notify=no
    fi

    local summary_file=${RELEASE_SUMMARY:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-summary.md}
    if [ "$release" = yes ]; then
        if grep -qF '[deploy_summary]' <<<"$head_directives"; then
            # The body: what follows the subject's paragraph, without the directive lines.
            summary=$(printf '%s\n' "$message" | awk 'body { print; next } /^[[:space:]]*$/ { body = 1 }' |
                grep -vE "$DIRECTIVE")
        fi
        if [ -z "$(tr -d '[:space:]' <<<"$summary")" ]; then
            summary=$(subjects "$range")
        fi
    fi
    # Leading and trailing blank lines dropped.
    printf '%s\n' "$summary" | awk 'NF { for (; blank > 0; blank--) print ""; print; seen = 1; next } seen { blank++ }' >"$summary_file" ||
        fail "the summary could not be written"

    output release "$release"
    output version "${version:-}"
    output tag "${version:+v$version}"
    output notify "$notify"
    output summary "$summary_file"
    if [ "$release" = yes ]; then
        echo "Releases $package $version ($why); the Langsys Logs post: $([ "$notify" = yes ] && echo sent || echo "not sent, [skip notification]")."
        local token
        token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
        echo "The release's notes:"
        echo "::stop-commands::$token"
        cat "$summary_file"
        echo "::$token::"
    else
        echo "Releases nothing ($why)."
    fi
}

held() {
    # A message that cannot be read withholds nothing, so the failure is reported.
    local message
    message=$(head_message) || echo "::warning::HEAD's message could not be read, so the failure is reported"
    if [ "$(bump_marker "$(directive_lines "$message")")" = none ]; then
        output held yes
    else
        output held no
    fi
}

stamp() {
    local version=${1:-}
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "no version to stamp"
    npm pkg set version="$version" || fail "package.json could not be stamped"
    local skill=skill/SKILL.md
    awk -v version="$version" '
        NR == 1 && /^---$/ { front = 1; print; next }
        front && /^---$/ { front = 0 }
        front && !done && /^  version: / { print "  version: " version; done = 1; next }
        { print }' "$skill" >"$skill.stamped" && mv "$skill.stamped" "$skill" || fail "$skill could not be stamped"
    grep -qx "  version: $version" "$skill" || fail "$skill has no version in its frontmatter"
    echo "Stamped $version into package.json and $skill."
}

publish() {
    local version=${1:-} summary=${2:-}
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "no version to publish"
    [ -r "$summary" ] || fail "no summary to release with"
    local tag=v$version package
    package=$(jq -r .name package.json) || fail "package.json could not be read"
    if version_tags --points-at HEAD | grep -qxF "$tag" &&
        [ "$(NPM_CONFIG_USERCONFIG=/dev/null npm view "$package@$version" version --prefer-online --fetch-retries=0 --fetch-timeout=20000 2>/dev/null)" = "$version" ]; then
        echo "npm already lists $package@$version: not publishing it again."
    else
        npm publish --provenance || fail "npm did not publish $package@$version, so no tag or GitHub release is made"
    fi
    if gh release view "$tag" >/dev/null 2>&1; then
        echo "The GitHub release $tag exists."
    else
        gh release create "$tag" --target "$(git rev-parse HEAD)" --title "$tag" --notes-file "$summary" >/dev/null ||
            fail "the tag $tag and its GitHub release could not be made"
        echo "Tagged $tag and made its GitHub release."
    fi
}

case "${1:-}" in
    plan | held | stamp | publish)
        command=$1
        shift
        "$command" "$@"
        ;;
    *) fail "usage: bash _dev_/release.sh plan [--pull-request] | held | stamp X.Y.Z | publish X.Y.Z SUMMARY_FILE" ;;
esac
