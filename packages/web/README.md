# Deploy the Spindle docs

Astro builds the site and Pagefind index into `dist/`. Cloudflare Workers Static Assets serves those files at `spindle.tools`. A second Worker redirects every request on `www.spindle.tools` to the same path and query on the apex with HTTP 301. Separate Workers keep the wildcard redirect off the apex. Neither Worker runs Spindle or needs a model key.

## Check a build

Run these commands from `packages/web` with the Node version in [mise.toml](mise.toml).

```sh
pnpm install --frozen-lockfile --filter spindle-web
pnpm build
pnpm verify
pnpm verify:deploy
```

Pull requests run these checks without Cloudflare credentials. The last command packages all three configurations in dry-run mode.

## Preview before switching DNS

Use a Cloudflare account with a [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). The default configuration publishes a public preview without attaching either production hostname.

```sh
pnpm exec wrangler login
pnpm exec wrangler whoami
pnpm exec wrangler deploy --env ""
```

Run `pnpm smoke https://spindle-docs-preview.<subdomain>.workers.dev` with the URL Wrangler prints. Keep the same local build for the comparison. Check search and navigation in a browser. Remove `spindle-docs-preview` in the Cloudflare dashboard when finished.

## Enable production

1. Confirm the account owns the active `spindle.tools` zone. Review existing DNS records and routes on both hostnames and save their values before cutover. Resolve conflicts before deploying. Cloudflare [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) provisions DNS and certificates for both hosts.
2. Create a GitHub Actions environment named `production` restricted to `main`. Add the environment variable `CLOUDFLARE_ACCOUNT_ID` and the environment secret `CLOUDFLARE_API_TOKEN`. Use a [Workers deployment token](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/) with Workers Scripts Edit on the target account and Workers Routes Edit on the target zone.
3. Set the **repository** Actions variable `DOCS_DEPLOY_ENABLED` to `true` when ready for the next push to `main` to attach both domains. The job checks this flag before entering the environment.

On each push to `main`, the Release workflow waits for CI, downloads the verified `spindle-docs` artifact from that run, verifies it again, then deploys `spindle-docs` followed by `spindle-docs-www`. This runs independently of npm publishing. Changes outside this package can affect the site because it reads the runtime version and conformance ledger at build time.

## Verify and roll back

The workflow compares the homepage, getting started guide, search files, sitemap, `robots.txt`, generated LLM docs (`llms.txt`, `llms-full.txt`, and Markdown pages), and custom 404 with the build, then checks the www redirect. To repeat it locally, extract the matching workflow artifact into an empty `dist/` and run `pnpm smoke https://spindle.tools https://www.spindle.tools`. If the first check fails, inspect DNS and certificate status. Content rewriting at the edge can also cause byte comparisons to fail.

A failed smoke check leaves the deployment live. Set `DOCS_DEPLOY_ENABLED` to `false` to pause future runs and check for a deployment already in progress. In Cloudflare, open **Workers & Pages**, select each affected Worker, and [roll back](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/) to its last good version under **Deployments**. The two deployments can succeed or fail independently. A version rollback leaves domain bindings in place. To undo a first cutover, detach the custom domains and restore the previous DNS records and routes. Verify the restored site before re-enabling deployment.
