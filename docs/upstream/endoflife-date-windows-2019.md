# Draft: add `windows-2019` to github-actions-runner-images (endoflife.date)

Status: draft only. Not submitted.

## Title

github-actions-runner-images: add the retired `windows-2019` runner image

## Body

The `github-actions-runner-images` product on endoflife.date has no cycle for `windows-2019`, although
`runs-on: windows-2019` is still common in workflows. GitHub deprecated the image and then retired it
(see the actions/runner-images announcements and the "Windows Server 2019 retirement" issue). Without a
cycle, tools that read endoflife.date data cannot tell users the label is end of life and report it as
unknown.

Requested cycle:

- name: `windows-2019`
- releaseDate: the date the image became generally available on GitHub-hosted runners
- eol: the date GitHub fully retired the image (jobs fail with no matching runner)
- link: the actions/runner-images retirement announcement

Please verify the dates against the announcement before merging; they are intentionally left to the
maintainer or submitter to fill in from the primary source.

Other labels such as `*-arm`, `macos-N-xlarge`, `macos-N-large` and `macos-N-intel` are aliases for
existing cycles and are normalised client-side, so only `windows-2019` needs new data.
