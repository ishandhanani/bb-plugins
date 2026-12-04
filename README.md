# bb-plugins

Plugins for [bb](https://bb.dev), the agentic IDE.

| Plugin | What it does |
| --- | --- |
| [`roundtable/`](roundtable/) | Group chat where several agents (different providers) share one transcript, get tagged with `@handle`, and go back and forth for a set number of turns. |
| [`review-desk/`](review-desk/) | GitHub PR board, Pierre diffs with inline threads, diffmap walkthroughs, analyst chat with code pills, and an extensible Review Graph PR factory ([`review-desk/factory/README.md`](review-desk/factory/README.md)). |
| [`short-titles/`](short-titles/) | Gives every new thread a 3-4 word title in place of bb's longer default. |
| [`automations/`](automations/) | Declarative definitions, prompts, scripts, and `sync.py` reconciler for scheduled BB automations. |
| [`bbd/`](bbd/) | Not a plugin: a Go daemon that keeps bb's state on whichever of two boxes is in use, through an R2 bucket. |

Each plugin directory is a self-contained plugin with its own `package.json`, `README.md`, and `PLUGIN_OVERVIEW.md`. `automations/` is a declarative config and sync tool (`./automations/sync.py diff|apply|export`). `bbd/` is a standalone Go program; see [`bbd/README.md`](bbd/README.md).

## Install & Develop

```sh
git clone git@github.com:ishandhanani/bb-plugins.git
cd bb-plugins
bb plugin install ./roundtable
bb plugin install ./review-desk
bb plugin install ./short-titles
```

Inside `review-desk/`:

```sh
npm test                       # fast unit tests for the Review Graph factory
npm run typecheck              # tsc --noEmit
bb plugin build .              # build server, app, and host bundles
bb plugin reload review-desk   # reload into running bb
```
