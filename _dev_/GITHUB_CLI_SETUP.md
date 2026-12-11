# GitHub CLI Setup

## Installation

### macOS (using Homebrew)

```bash
brew install gh
```

### macOS (using MacPorts)

```bash
sudo port install gh
```

### Other platforms

Visit: https://cli.github.com/manual/installation

## Authentication

### Interactive Setup (Recommended)

```bash
gh auth login
```

This will prompt you to:

1. Choose GitHub.com or GitHub Enterprise
2. Choose authentication method (browser or token)
3. If browser: Opens GitHub to authorize the CLI
4. If token: Paste a Personal Access Token

### Using Personal Access Token

1. Generate a token at: https://github.com/settings/tokens/new
2. Select scopes:
    - `repo` (Full control of private repositories)
    - `workflow` (Update GitHub Action workflows)
    - `write:packages` (Upload packages to GitHub Package Registry)

3. Authenticate:

```bash
gh auth login --with-token < token.txt
```

### Check Authentication Status

```bash
gh auth status
```

## Where `gh` Is Used

Releases run in GitHub Actions, where `gh` uses the workflow's own token: `_dev_/release.sh`
makes the tag and the GitHub release (`gh release view`, `gh release create`), and
`_dev_/announce-release.sh` reads the release it posts (`gh api repos/langsys/langsys-js-svelte/releases/tags/vX.Y.Z`).
Nothing is released from a maintainer's machine (`_dev_/PUBLISHING.md`).

Locally, signed in, `gh` serves:

1. **The post a release makes**, without posting it:

    ```bash
    bash _dev_/announce-release.sh --dry-run vX.Y.Z
    ```

2. **The release test**, `node --test _dev_/release.test.mjs`, which reads back the repository's
   merge settings and the `npm-publish` environment's deployment rules. GitHub shows the merge
   settings only to the repository's admins; for anyone else that check is skipped.

## Security Notes

- The GitHub CLI stores credentials securely in your system keychain
- No API keys or tokens are stored in your repository
- Authentication persists across terminal sessions
- You can revoke access anytime from GitHub settings
