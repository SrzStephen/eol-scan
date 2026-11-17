# EOL Scan for VS Code

Flags runtimes, tools and container images in your workspace that are past end of life, or close to it, right where they are declared. Lifecycle data comes from [endoflife.date](https://endoflife.date). This extension is not affiliated with or endorsed by endoflife.date.

![Diagnostics, inline EOL text, the tree view and the Problems panel in VS Code](https://raw.githubusercontent.com/SrzStephen/eol-scan/main/docs/demo/vscode.gif)

## What the colours mean

| Tier | Meaning |
| --- | --- |
| Red | End of life reached |
| Purple (eoss) | Standard support ended; paid extended support remains |
| Yellow | Security support ends soon |
| Orange | Active support ended, security fixes only |

## Get started

1. Install the extension.
2. Open a repository that contains any of the files listed below.
3. See findings in the Problems panel and in the End of Life view in the activity bar.

## Supported files

| Ecosystem | Files |
| --- | --- |
| Version files | `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.java-version`, `.tool-versions`, `mise.toml`, `.mise.toml`, `.sdkmanrc`, `rust-toolchain`, `rust-toolchain.toml`, `global.json`, `go.mod` |
| Containers | `Dockerfile`, `Dockerfile.*`, `*.Dockerfile`, `Containerfile`, `Containerfile.*`, `*compose*.yml`/`.yaml`, `values*.yml`/`.yaml`, YAML under `k8s`, `kubernetes`, `manifests`, `deploy`, `charts` or `helm`, devcontainer files |
| CI and infrastructure | `.github/workflows/*.yml`, `.gitlab-ci.yml` and `.gitlab/ci/**` (includes and `extends:` resolved), `*.tf`, `*.tf.json`, `*.tfvars`, `*.tfstate`, CloudFormation and SAM templates, `*.bicep`, ARM templates, Ansible playbooks and roles |
| AI models | Source files that use an AI SDK (Python, notebooks, JS/TS, C#, Java, Kotlin, Go), `.env*`, LiteLLM `config.yaml`, Spring AI `application.yml`, `.claude/settings.json` |
| JavaScript | `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml` |
| Python | `pyproject.toml`, `requirements*.txt`, `Pipfile.lock`, `uv.lock`, `poetry.lock` |
| Ruby | `Gemfile`, `Gemfile.lock` |
| PHP | `composer.json`, `composer.lock` |
| .NET | `*.csproj`, `*.fsproj`, `*.vbproj`, `Directory.Build.props`, `packages.lock.json` |
| Java | `pom.xml`, `build.gradle`, `build.gradle.kts` |

## Features

- **Diagnostics** on the line that declares the version, with a squiggle and a Problems-panel entry.
- **Gutter icons, overview-ruler marks and inline text** such as `● EOL 2 years ago` or `● EOAS in 13 days`.
- **Status bar** item showing error, warning and info counts (shield icon plus codicons), with an error background when there are end-of-life findings and a warning background when there are only ending-soon findings (no background for newer-cycle-only, clean, stale or error states). Its tooltip shows the counts and a Rescan link. Commands `Show EOL problems` and `Show EOL summary` are available from the Command Palette.
- **Tree view** in the activity bar, grouped by status, file or product, with the latest supported version in each item's tooltip. When there is nothing to show it displays a clean-state message, or a catalog error with a Retry action.
- **Upgrade quick fix** `Upgrade <product> to <cycle>`, offered for `.nvmrc` and `.node-version`, for Dockerfile and Containerfile `FROM image:tag` lines where the cycle leads the tag (for example `node:16-alpine` becomes `node:26-alpine`; digest-pinned images are never edited), and for `.python-version`, `.ruby-version` and `.java-version` when the file holds a bare cycle such as `3.8`. Other files offer **Copy upgrade suggestion** instead.
- **Ignore quick fixes:** ignore a finding until a date, or in this file, written to `.eolrc.toml`.
- **Open on endoflife.date** from the tree.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `eol.severity.red` / `eoss` / `orange` / `yellow` | `error` / `warning` / `information` / `warning` | Diagnostic severity per tier |
| `eol.decorations.gutter` / `overviewRuler` / `inlineText` | `true` | Toggle each decoration |
| `eol.tree.groupBy` | `status` | `status`, `file` or `product` |
| `eol.offline` | `false` | Never fetch data from endoflife.date |
| `eol.serverPath` | empty | Custom language server module (machine scope) |
| `eol.trace.server` | `off` | Trace client/server messages |

Colours can be changed through `workbench.colorCustomizations` (`eol.redColor`, `eol.eossColor`, `eol.orangeColor`, `eol.yellowColor`).

## Configuration file

Put a `.eolrc.toml` at the repository root to change tiers, thresholds, includes and excludes, or to ignore findings. See the [project README](https://github.com/SrzStephen/eol-scan#configuration) for the full format. The same file is used by the `eol-scan` CLI, which you can run in CI and pre-commit. New sections: `[tiers.eoss]`, `[ai] source_scan`, and `respect_gitignore`. The server rescans when `.env`, `*.tfvars`, `*.tfstate`, `include` globs and files read by detectors (such as GitLab includes) change.

## Network

The extension downloads lifecycle data from `https://endoflife.date/api/v1` and caches it. Set `eol.offline` to stop all requests. No workspace contents are sent anywhere.

## License

MIT
