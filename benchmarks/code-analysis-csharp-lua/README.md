# C# and Lua adapters on public projects

Measured 16 December 2026 on branch `feat/csharp-adapter` at `aff85d2` (issue #1836).
Linux container, 4 vCPU, Node 22. Default configuration, no `csharp`/`lua` options.
The adapters were also tested on a large private Unity + Lua client
(about 9.4k C# files plus its Lua scripts). Only aggregates are reported for that project.

## Projects

| Project | Commit | Kind |
|---|---|---|
| [MaterialDesignInXamlToolkit](https://github.com/MaterialDesignInXAML/MaterialDesignInXamlToolkit) | `6e96311b` | WPF desktop, SDK-style .csproj |
| [Jellyfin](https://github.com/jellyfin/jellyfin) | `27d29796` | ASP.NET server, 44 projects |
| [BoatAttack](https://github.com/Unity-Technologies/BoatAttack) | `6acf5f77` | Unity, asmdef + local packages |
| [tolua](https://github.com/topameng/tolua) | `729e306c` | Unity C#/Lua binding (C# and Lua) |
| [Kong](https://github.com/Kong/kong) | `a9e130ee` | Lua (OpenResty) gateway |

## Results

Calls bound = calls whose target is one analyzed function. The rest stay
`unresolved` with a reason. "Product" counts only files with role `source`.
Peak RSS is for the whole `extractFacts` process.

| Project | Lang | Layout | Files | Parse errors | Assemblies | Time | Peak RSS | Calls | Bound | Bound (product) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| MaterialDesignInXamlToolkit | C# | dotnet | 776 | 0 | 15 | 1.5 s | 305 MB | 16,024 | 24.6 % | 26.3 % |
| Jellyfin | C# | dotnet | 2,295 | 0 | 44 | 7.8 s | 670 MB | 100,969 | 12.1 % | 24.0 % |
| BoatAttack | C# | unity | 89 | 0 | 8 | 0.5 s | 219 MB | 1,978 | 22.3 % | 22.3 % |
| tolua | C# | loose¹ | 127 | 0 | 1 | 0.8 s | 248 MB | 10,523 | 63.8 % | 63.8 % |
| tolua | Lua | – | 109 | 0 | – | 0.6 s | 233 MB | 6,314 | 18.2 % (21.6 %²) | 18.2 % |
| Kong | Lua | – | 1,310 | 0 | – | 3.5 s | 572 MB | 97,864 | 10.5 % (12.9 %²) | 19.1 % (27.5 %²) |
| Private Unity client | C# | unity | 9,420 | 0 | – | 47 s³ | – | 502,809 | 41.0 % | – |
| Private Unity client | Lua | – | – | 0 | – | 57 s³ | – | 310,140 | 45.2 % | – |

¹ The repository ships an empty `ProjectSettings/`, so it is not detected as a Unity project.
² Excluding calls to the Lua standard library (`lua-builtin`).
³ Windows desktop, full `check` including graph and rules; Lua measured at `ba93ac4`, before the last two Lua fixes.

For comparison, the existing lexical adapters on the same container: archify's own
code-analysis module (JS) 49.8 %, cobra (Go) 49.8 %, httpx (Python) 10.9 %,
gson (Java) 4.5 %, express (JS) 2.6 %. Most unresolved calls go to code outside the
project (BCL, Unity, NuGet, OpenResty `ngx.*`), to values typed only at run time,
or to test-framework helpers (`assert.*`, `it`, `describe` in Kong's `spec/`).

## Spot checks

`spot-check.mjs` re-reads every bound call and checks that the callee name at the
call position equals the target's name: 0 mismatches in all six runs. In addition,
8 random bindings per run and 12 random cross-file Lua bindings were read by hand.
One defect was found and fixed before these numbers were taken: in tolua, a bare
call to a function-local alias (`local format = string.format`) bound to an
unrelated global `format` in another file (`aff85d2`; scoped to the enclosing
functions afterwards, so `local f = f` caches keep binding). The tolua Lua row
reflects that final rule. All other sampled bindings
were correct. On the private project, about 150 bindings were checked by hand over
several rounds; the wrong-target classes found there (test stubs, member names
taken as types, duplicate package samples) are fixed and covered by tests.

## Reproduce

```sh
node --max-old-space-size=8192 benchmarks/code-analysis-csharp-lua/measure.mjs <repo> csharp|lua
node benchmarks/code-analysis-csharp-lua/spot-check.mjs <repo> csharp|lua
```

`results.jsonl` and `product.jsonl` hold the raw output of these runs.
