#!/usr/bin/env bash
# netlify-ignore.sh — decide whether a push is worth a Netlify deploy.
#
# Netlify ignore-command contract:
#   exit 0   => SKIP the deploy (nothing user-facing changed)
#   exit !=0 => RUN the deploy
#
# Travel Intelligence is a no-build static site (netlify.toml: publish="."),
# so the SERVED files are exactly what's in the repo:
#   *.html        pages (index, about, guide, roadmap, 404)
#   app.js, style.css, sw.js
#   icons/**, manifest.json, robots.txt
#   netlify/**, netlify.toml, package.json/package-lock.json
# Doc/dev-only churn skips the deploy: *.md, tests/, .gitignore.
#
# Referenced from netlify.toml:  [build] ignore = "bash scripts/netlify-ignore.sh"

set -u

# No previous build to diff against (first build, cache cleared) -> build, to be safe.
if [ -z "${CACHED_COMMIT_REF:-}" ]; then
  echo "netlify-ignore: no cached commit ref; building."
  exit 1
fi

# Same commit as the last build -> a diff is trivially empty and would "skip".
# Netlify sets CACHED_COMMIT_REF to this commit when the build cache is
# missing, so one lost cache cancels every production deploy after it.
# Fitness Log stayed on a 2026-11-14 build until 2026-12-07 this way, and
# Streaming Scout hit it in October. Added here 2026-12-07.
# Never trust "nothing changed" when there is nothing to compare; build.
if [ "$CACHED_COMMIT_REF" = "${COMMIT_REF:-}" ]; then
  echo "netlify-ignore: cached ref equals this commit; nothing to compare, building."
  exit 1
fi

# git diff --quiet exits 0 when the listed paths are unchanged (-> skip),
# non-zero when they changed or refs can't be compared (-> build).
if git diff --quiet "$CACHED_COMMIT_REF" "$COMMIT_REF" -- \
  '*.html' \
  app.js \
  style.css \
  sw.js \
  icons \
  manifest.json \
  robots.txt \
  netlify \
  netlify.toml \
  data \
  package.json package-lock.json
then
  echo "netlify-ignore: no user-facing changes; skipping deploy."
  exit 0
else
  echo "netlify-ignore: user-facing changes detected; building."
  exit 1
fi
