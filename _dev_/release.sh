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
#       --pull-request, the pull request in $GITHUB_EVENT_PATH stands in for HEAD, its title as the
#       subject line and its description as the text, as its merge will hold them: a dry run before
#       the merge, which also fails for a directive line of the description over 72 characters.
#       Fails before anything is published for a version marker it does not know, two different
#       named versions, a version not above the last or above every version npm lists, a re-run of
#       a version npm lacks below one it lists, a last version's tag on a line HEAD does not hold, a
#       HEAD that names no version before the first release this script makes, a pull request
#       lookup that fails, and a HEAD whose pull request's description was edited after the merge.
#
#   bash _dev_/release.sh held
#       Whether HEAD's markers withhold its release ([bump:none]), as held=yes or held=no: a failed
#       run posts its failure notice only for a merge that was to release. A HEAD that cannot be
#       read, or whose pull request cannot be read as merged, withholds nothing.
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
# A commit's text. A commit is read as its subject line, read as it is, and its text, the part of its
# message below the subject line. GitHub writes a merge commit's body from the pull request's
# description hard-wrapped at 72 columns, breaking every longer line at its spaces, so the body would
# give notes with their bullets broken, and a marker named in a sentence could stand alone on a line.
# A commit's text is therefore its pull request's description when GitHub lists a merged pull request
# whose merge_commit_sha is the commit (gh api repos/<owner>/<repo>/commits/<sha>/pulls, which also
# lists the pull request of each commit on its branch) and that description equals the commit's body
# once every space, tab, carriage return and line feed is removed from both. A line of the description
# is then a directive line only when the body holds the same line, leading and trailing whitespace
# aside. So the text never holds a directive line the body lacks, and only a commit whose body holds
# one is looked up. A commit no pull request merged is read as its body. A description that no longer
# equals the body was edited after the merge: HEAD's fails the plan, to be re-run once the
# description is put back as merged, and an earlier commit is read as its body. A lookup that fails,
# rather than finding no such pull request, fails the plan.
#
# The markers. A marker counts only on a directive line, a line of a commit's subject or text of
# nothing but [...] markers and whitespace, read without carriage returns, so a marker named in a
# sentence is never read; one inside a fenced code block counts. The version markers are
# [version:X.Y.Z] (three numbers in digits, none starting with 0 unless it is 0) and
# [bump:major|minor|patch|none]; any other [version:...] or [bump:...] on a line read for the version
# fails the run, and so do two different [version:X.Y.Z]. HEAD's directive lines decide; only when
# they hold no version marker do those of every commit since the last version tag, [bump:none] taken
# out of them, since only HEAD withholds a release. The first found of [version:X.Y.Z], [bump:none],
# [bump:major], [bump:minor] and [bump:patch] decides; none gives a patch.
#
# The version. The last version is the highest vX.Y.Z tag in the repository (tags such as
# v-last-svelte4-compat are not versions). When an untagged HEAD does not reach it, a later merge was
# released first: if the tagged commit descends from HEAD, that release holds HEAD's changes and
# nothing is released; otherwise the run fails. Until the last version's tag is on a commit holding
# this script, which is until the first release it makes, every HEAD carries [version:X.Y.Z] or
# [bump:none]: main may hold changes past the last tag, and a first version is chosen, never computed.
# A HEAD that already carries a vX.Y.Z tag is released as that version whatever its markers say,
# without these checks, so its run can be re-run; but never as a version npm lacks below one it
# lists, which only a tag pushed by hand can call for.
#
# The summary: with [deploy_summary] on a directive line of HEAD, HEAD's text without its directive
# lines, which for a merge is the pull request's description as it was written; otherwise, or when
# that leaves nothing, the subjects of the commits since the last version tag, newest first, as a
# "- <subject>" list of at most 15, without merge commits, subjects starting "Release v", "[bump:" or
# "[version:", or commits with [skip changelog] on a directive line. [skip notification] on a
# directive line of HEAD, without [notify] beside it, leaves the release unannounced.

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

# The directive lines of $1, each without its leading and trailing whitespace.
trimmed_directive_lines() {
    directive_lines "$1" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//'
}

# The directory the commits read are kept in, each read once, as <sha>.text, its text without
# carriage returns; <sha>.marks, the text's directive lines, trimmed; <sha>.directives, those and the
# subject line's when it is one; and <sha>.status, read_commit's status.
READ=
HEAD_SHA=

prepare() {
    git rev-parse -q --verify HEAD >/dev/null || fail "no commit to release"
    HEAD_SHA=$(git rev-parse HEAD)
    READ=$(mktemp -d) || fail "no temporary directory"
    trap 'rm -rf "$READ"' EXIT
}

# The pull requests GitHub lists for commit $1, as JSON. The repository is the workflow's, or else the
# one gh finds from the checkout's remote.
pulls() {
    local repository=${GITHUB_REPOSITORY:-}
    [ -n "$repository" ] || repository='{owner}/{repo}'
    gh api "repos/$repository/commits/$1/pulls?per_page=100"
}

# Reads commit $1, as described above, into $READ. Its status: 0 read; 2 read as its body, since its
# pull request's description was edited after the merge; 1 the lookup failed; 3 its message could not
# be read. A failure is never kept, and it runs in this shell, never in a command substitution, so
# each caller fails the run or reports it as it means.
read_commit() {
    local sha=$1 file=$READ/$1 message subject body= text marks found description status=0
    if [ -e "$file.status" ]; then
        return "$(<"$file.status")"
    fi
    message=$(git log -1 --format=%B "$sha" 2>/dev/null) || return 3
    subject=${message%%$'\n'*}
    if [[ $message == *$'\n'* ]]; then
        body=${message#*$'\n'}
    fi
    text=${body//$'\r'/}
    marks=$(trimmed_directive_lines "$text")
    if [ -n "$marks" ]; then
        found=$(pulls "$sha" | jq -j --arg sha "$sha" '
            [.[] | select(.merged_at != null and .merge_commit_sha == $sha)]
            | if length == 0 then "none" else "pull request:" + (.[0].body // "") end') || return 1
        case $found in
            none) ;;
            'pull request:'*)
                description=${found#pull request:}
                if [ "$(printf '%s' "$description" | tr -d ' \t\r\n')" = "$(printf '%s' "$body" | tr -d ' \t\r\n')" ]; then
                    text=${description//$'\r'/}
                    marks=$(trimmed_directive_lines "$text" | grep -Fx -f <(printf '%s\n' "$marks"))
                else
                    status=2
                fi
                ;;
            *) return 1 ;;
        esac
    fi
    printf '%s' "$text" >"$file.text" &&
        printf '%s\n' "$marks" >"$file.marks" &&
        { trimmed_directive_lines "${subject//$'\r'/}"; printf '%s\n' "$marks"; } >"$file.directives" &&
        echo "$status" >"$file.status" || return 3
    return "$status"
}

# Reads a commit before HEAD: one whose description was edited after the merge is read as its body.
read_earlier() {
    read_commit "$1"
    case $? in
        0 | 2) ;;
        1) fail "the pull request that merged commit $1 could not be looked up" ;;
        *) fail "the message of commit $1 could not be read" ;;
    esac
}

# Reads HEAD for the plan: a pull request's dry run from its event, a commit as read_commit does.
read_head() {
    local file=$READ/$HEAD_SHA line
    if [ "${1:-}" = "--pull-request" ]; then
        local title text marks
        title=$(jq -r '.pull_request.title // ""' "${GITHUB_EVENT_PATH:-}") &&
            text=$(jq -j '.pull_request.body // ""' "$GITHUB_EVENT_PATH") ||
            fail "the pull request could not be read from the event"
        text=${text//$'\r'/}
        # Every directive line of the description counts, as it will in the merge commit, which
        # GitHub writes wrapped at 72 columns: a longer one would be split there, and never read.
        while IFS= read -r line; do
            [ "${#line}" -le 72 ] ||
                fail "a directive line of the description is ${#line} characters long, and GitHub writes the description into the merge commit wrapped at 72 columns, which splits it: $line"
        done < <(directive_lines "$text")
        marks=$(trimmed_directive_lines "$text")
        printf '%s' "$text" >"$file.text" &&
            printf '%s\n' "$marks" >"$file.marks" &&
            { trimmed_directive_lines "${title//$'\r'/}"; printf '%s\n' "$marks"; } >"$file.directives" ||
            fail "the pull request could not be read from the event"
        return
    fi
    read_commit "$HEAD_SHA"
    case $? in
        0) ;;
        1) fail "the pull request that merged HEAD could not be looked up" ;;
        2) fail "the description of the pull request that merged HEAD was edited after the merge, so neither it nor the merge commit, which holds it wrapped, is the text merged: put the description back as it was merged, then re-run this run" ;;
        *) fail "HEAD's message could not be read" ;;
    esac
}

# The text of commit $1 as read, without its directive lines.
without_directive_lines() {
    local file=$READ/$1 line trimmed marks
    marks=$'\n'$(<"$file.marks")$'\n'
    while IFS= read -r line || [ -n "$line" ]; do
        if [[ $line =~ $DIRECTIVE ]]; then
            trimmed=${line#"${line%%[![:space:]]*}"}
            trimmed=${trimmed%"${trimmed##*[![:space:]]}"}
            case $marks in
                *$'\n'"$trimmed"$'\n'*) continue ;;
            esac
        fi
        printf '%s\n' "$line"
    done <"$file.text"
}

# The subjects of the commits in the range $1, newest first, for the summary, into $READ/subjects.
subjects() {
    local count=0 line sha subject
    git log --no-merges --format='%H %s' "$1" >"$READ/log" || fail "the commits in $1 could not be read"
    : >"$READ/subjects"
    while [ "$count" -lt 15 ] && IFS= read -r line; do
        sha=${line%% *}
        subject=${line#* }
        subject=${subject//$'\r'/}
        read_earlier "$sha"
        if grep -qF '[skip changelog]' "$READ/$sha.directives"; then
            continue
        fi
        case $subject in
            'Release v'* | '[bump:'* | '[version:'*) continue ;;
        esac
        printf -- '- %s\n' "$subject" >>"$READ/subjects"
        count=$((count + 1))
    done <"$READ/log"
}

plan() {
    local package
    prepare
    package=$(jq -r .name package.json) || fail "package.json could not be read"
    git cat-file -e "$HEAD_SHA^{commit}" 2>/dev/null || fail "HEAD's message could not be read"

    local head_tag last_tag range version release=yes why summary= head_directives=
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
    if [ "$release" = yes ]; then
        read_head "${1:-}"
        head_directives=$(<"$READ/$HEAD_SHA.directives")
    fi

    local listed versions
    if [ -n "$head_tag" ]; then
        # A re-run publishes only what npm lacks, and never a version below one npm lists: npm would
        # refuse it as latest.
        versions=$(npm_versions "$package") || fail "npm's versions of $package could not be read"
        if ! grep -qxF "$version" <<<"$versions"; then
            while IFS= read -r listed; do
                [ -z "$listed" ] || above "$version" "$listed" ||
                    fail "$head_tag is on HEAD, and npm lacks $version but lists $listed: a re-run never publishes a version below one npm lists"
            done <<<"$versions"
        fi
    elif [ "$release" = yes ]; then
        local read_lines=$head_directives bump unknown sha
        bump=$(bump_marker "$head_directives")
        if [ -z "$bump" ]; then
            git rev-list "$range" >"$READ/range" || fail "the commits in $range could not be listed"
            while IFS= read -r sha; do
                [ "$sha" != "$HEAD_SHA" ] || continue
                read_earlier "$sha"
                read_lines=$(printf '%s\n%s' "$read_lines" "$(<"$READ/$sha.directives")")
            done <"$READ/range"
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
            summary=$(without_directive_lines "$HEAD_SHA")
        fi
        if [ -z "$(tr -d '[:space:]' <<<"$summary")" ]; then
            subjects "$range"
            summary=$(<"$READ/subjects")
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
    prepare
    # A HEAD that cannot be read as merged withholds nothing, so the failure is reported.
    read_commit "$HEAD_SHA"
    case $? in
        0)
            if [ "$(bump_marker "$(<"$READ/$HEAD_SHA.directives")")" = none ]; then
                output held yes
                return
            fi
            ;;
        1) echo "::warning::the pull request that merged HEAD could not be looked up, so the failure is reported" ;;
        2) echo "::warning::the description of the pull request that merged HEAD was edited after the merge, so the failure is reported" ;;
        *) echo "::warning::HEAD's message could not be read, so the failure is reported" ;;
    esac
    output held no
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
