# jig

Fabryka oprogramowania dla agentów CLI (OpenCode, Claude Code, Codex, Antigravity), niezależna od harnessu. Konfigurację fabryki stroi się jak algorytm ML: warianty, ablacje, porównania harnessów, a wszystko mierzone liczbami, bez treści.

> Status: **PoC** (M1 + kawałek M2 z [PRD](docs/PRD.md)). Pakiet npm: `jig-cli`, komenda: `jig`.

## Jak to działa

```
factory.yaml ──► jig plan   (rozwiązany config + fingerprint)
             ──► jig check  (dry run na tej maszynie, zero tokenów; jig niczego nie instaluje)
             ──► jig run    (etap po etapie)
                   ├─ git worktree per etap, z commita poprzedniego etapu (commit = handoff)
                   ├─ hermetyczna sesja ACP: izolowany config harnessu, tylko poświadczenia
                   ├─ proxy MCP jig, składane z configu etapu:
                   │    upstreamy w dowolnym języku, allowlista, budżety, checki jako narzędzia
                   ├─ bramki po każdej turze → feedback do agenta, do max_rounds
                   ├─ checki ukryte (visibility: hidden) na końcu: agent ich nie widzi
                   └─ telemetria: tylko liczby i identyfikatory (zod, odrzuca resztę)
             ──► jig report (per przebieg / per wariant)
```

Jądro nie woła LLM, nie ma własnej pętli narzędzi i nie zarządza kontekstem agenta (PRD 5.1). Kod jest funkcyjny: decyzje (uprawnienia, werdykt bramek, statystyki tury) to czyste funkcje danych, a IO zostaje na brzegach.

## Szybki start

```sh
bun install                      # harnessy (OpenCode v2, claude-agent-acp, codex-acp) są przypięte w devDependencies
bun run demo:init                # .demo/project: mały projekt TS z błędem typu
bun run jig check examples/demo/factory.yaml --project .demo/project
bun run jig run examples/demo/factory.yaml --project .demo/project --task "Resolve tracker issue ENG-1." --task-id ENG-1
bun run jig report
```

Eksperyment, czyli wszystkie warianty po kolei, z dry runem każdego przed startem:

```sh
bun run jig experiment examples/demo/factory.yaml harness --project .demo/project --task "Resolve tracker issue ENG-1." --task-id ENG-1
bun run jig report --by-variant
```

## Demo (`examples/demo`)

| Etap | Harness | Narzędzia | Bramki |
|---|---|---|---|
| `plan` | OpenCode | `tracker__get_issue`, `tracker__search_issues` (serwer MCP w Pythonie; `delete_issue` nigdy nie jest wystawiony) | źródła nietknięte, `PLAN.md` istnieje, `require: tracker__get_issue` |
| `implement` | OpenCode (wariant: Claude / Codex / Antigravity) | `check__deterministic_types` (tsc jako narzędzie) | tsc, banned-patterns, **ukryty** test wyniku |

Eksperymenty: `harness` (4 harnessy na etapie implement) i `banned_ablation` (`banned=identity`).

## Pluginy

Manifest `plugins/<id>/plugin.yaml`: `requires` (tylko sprawdzane, z podpowiedzią instalacji), `run.cmd`, `output.format` (`tsc` | `lines` | `exit-code`), domyślne `role` (block/warn/shadow), `visibility` (agent/gate/hidden) i `renderer` (raw/top_n/summary). Wbudowane: `tsc`, `banned-patterns`, `command`. Każdy slot przyjmuje `plugin: identity`.

## Dane

- `~/.jig/telemetry.jsonl`: tylko liczby i identyfikatory (`JIG_HOME` zmienia katalog).
- `~/.jig/runs/<run>/<stage>/wt`: worktree etapu, zostaje po przebiegu; gałąź `jig/<run>/<stage>`.
- `~/.jig/runs/<run>/run.json`: lokalny zapis przebiegu (ścieżki, gałęzie); nie trafia do telemetrii.

## Ograniczenia PoC

- workflow liniowy (bez grafu i krawędzi warunkowych); proza wstrzykiwana do promptu, a nie renderowana natywnie (F12a);
- feedback tylko po turze (bez `_session/steering`); brak strażnika kontekstu (liczba `context_used` jest zbierana);
- raport ze średnimi, bez przedziałów ufności i par (M4); brak laboratorium (M5);
- Codex egzekwuje uprawnienia trybem sandboxa, nie pytaniem per wywołanie.

`spike/` zawiera skrypty ze spike'u technicznego (wyniki w PRD, sekcja 11).
