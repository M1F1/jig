# PRD: jig (software factory dla agentów CLI)

| | |
|---|---|
| Status | szkic v0.1, po spike'u technicznym |
| Data | 2026-11-27 |
| Spike | `spike/` (wyniki w sekcji 11) |
| PoC | `src/` (CLI `jig`, pakiet npm `jig-cli`) |

## 1. Problem

Zespoły i pojedyncze osoby budują własne „software factories” wokół agentów CLI: łańcuchy agent → testy → review → PR, jak na diagramie Visdom (VirtusLab). Każda fabryka to dziesiątki decyzji: które lintery i z jakim configiem, jakie reguły architektury, jakie testy, jaki harness i model na którym kroku, ile kontekstu dać agentowi, kiedy uruchamiać checki. Dziś te decyzje podejmuje się na wyczucie. Nikt nie wie, który element faktycznie poprawia wynik, a który tylko kosztuje tokeny i czas.

Lauren Tan (poteto, „All Code Is Slop”) pokazuje, że działa **piramida checków**: deterministyczne reguły w kodzie (typy, lint, granice architektury, zakazane wzorce), weryfikacja (runtime, property-based, formalna) i proza (AGENTS.md, skille). Nie mówi jednak, *które* checki dają najwięcej w *danym* repo.

## 2. Wizja

**jig traktuje fabrykę jak algorytm ML, który operator stroi.** Cała fabryka to jeden deklaratywny plik `factory.yaml`, czyli hiperparametry. jig uruchamia workflow na różnych harnessach przez standardowy protokół (ACP), mierzy wszystko, co policzalne (bez treści), i pozwala prowadzić eksperymenty: A/B, ablacje, porównania harnessów. Celem jest znalezienie najlepszej konfiguracji dla konkretnego repozytorium.

## 3. Cele i niecele

**Cele**
- G1. Deklaratywna, maksymalnie konfigurowalna fabryka: każdy element jest pluginem albo `identity`.
- G2. Niezależność od harnessu: OpenCode v2 (priorytet), Claude Code, Codex, Antigravity CLI (następca Gemini CLI).
- G3. Pomiar wszystkiego, co policzalne, per przebieg, węzeł i sesję.
- G4. Eksperymenty (A/B, ablacje, shadow) z uczciwym porównaniem: fingerprint configu, te same zadania.
- G5. Laboratorium odtwarzające przebiegi autonomicznie na innych maszynach, nie u operatora.
- G6. Porównywanie fabryk między użytkownikami (tylko liczby).

**Niecele**
- N1. Własna pętla agenta: używamy harnessów, nie piszemy nowego (czerwone linie R1–R4, sekcja 5.1).
- N2. Przechowywanie treści (promptów, kodu, argumentów narzędzi, outputów).
- N3. Framework agentowy (LangGraph itp.).
- N4. Hosting modeli lub proxy LLM.
- N5. W v1: pełna obsługa trybu interaktywnego (człowiek pracuje sam w swoim agencie). Tam tylko pomiar pasywny.
- N6. Instalacja narzędzi, serwerów MCP i harnessów: należy do środowiska (menedżer pakietów, obraz Dockera, opcjonalnie firmowy menedżer artefaktów). jig tylko weryfikuje i wskazuje źródło.

## 4. Użytkownicy

- **Operator fabryki** (tech lead, platform engineer): stroi config, czyta raporty, decyduje o promocji wariantów.
- **Developer**: zleca zadania fabryce i nie powinien odczuwać trackingu.
- **Laboratorium** (zdalne runnery): odtwarza przebiegi z innymi configami.

## 5. Model pojęciowy: mikrokernel

| Warstwa | Opis | Zmienność |
|---|---|---|
| **Kernel** | silnik workflow, klient ACP, uruchamianie pluginów, bramki, rejestrator, fingerprint | stały, żeby porównania były uczciwe |
| **Szkielet** | sloty według piramidy: `deterministic` / `verification` / `prose` | wersjonowany (`skeleton: x@v1`) |
| **Plugin** | narzędzie + wersja + config, albo `identity` | hiperparametr |
| **Kontekst** | język, framework, styl architektury | parametr wolny: mierzony przed i po, nie A/B |
| **Workflow** | graf węzłów (spec → plan → implement → verify → review → PR) | hiperparametr |
| **Węzeł** | jedna sesja ACP: harness, model, narzędzia MCP, proza, uprawnienia, bramka, `max_rounds` | hiperparametr |

**Zasada minimum:** każdy węzeł dostaje tylko te narzędzia i ten kontekst, które deklaruje config. Samo „minimum” jest parametrem do strojenia.

**Dwa źródła narzędzi agenta:**
1. wbudowane narzędzia harnessu (read/edit/shell/search): ograniczane uprawnieniami i trybami sesji, obserwowane przez zdarzenia ACP;
2. narzędzia fabryki dostarczane przez **serwer MCP jig** per sesja: checki z piramidy, feature map, sterowanie aplikacją. Liczone dokładnie po naszej stronie.

### 5.1 Zasady architektury: orchestrator to nie harness

W ACP są dwie role: **agent** (harness) i **klient** (np. edytor Zed). jig jest **klientem**, czyli „edytorem bez ekranu, który prowadzi proces”. Harness jest pętlą agenta, a jig pętlą procesu.

| | Harness (OpenCode, Claude, Codex, Antigravity) | Orchestrator jig |
|---|---|---|
| Woła model LLM | tak, w pętli | **nigdy** (w kernelu) |
| Wykonuje narzędzia agenta (edit, shell) | tak | nie: udostępnia je przez MCP i pozwala albo odmawia |
| Zarządza kontekstem (kompakcja, pamięć) | tak | nie |
| Decyduje o następnym kroku | model (losowo) | config (deterministycznie) |
| Jednostka pracy | tura, wywołanie narzędzia | węzeł, bramka, przebieg, wariant |
| Odpowiednik | kompilator | CI / Kubernetes |

**Zasada nadrzędna:** kernel jest deterministyczny, a cała losowość mieszka w sesjach harnessów. Config to deterministyczny program, a agent to losowy komponent, który mierzymy. Gdyby orchestrator sam podejmował decyzje modelem, byłyby dwa źródła losowości i nie dałoby się przypisać zmiany wyniku do zmiany configu.

**Czerwone linie.** Przekroczenie którejkolwiek oznacza, że jig staje się harnessem. Każda zmiana, która by to zrobiła, wymaga świadomej decyzji i aktualizacji tego dokumentu.

- **R1. Brak wywołań modelu w kernelu.** Ocena przez LLM (np. jakość review) może istnieć tylko jako **plugin typu `check`** w slocie: mierzony, wersjonowany, wyłączalny przez `identity`. Nigdy nie jest częścią pętli sterowania.
- **R2. Brak własnej pętli narzędzi.** Narzędzia w jig MCP to deterministyczne funkcje (checki, odczyt z Jiry, sterowanie aplikacją), a nie podagenci.
- **R3. Brak zarządzania kontekstem agenta.** Kompakcję i pamięć robi harness. jig dostarcza na wejściu węzła tylko prozę ze slotów i jawny handoff z poprzedniego węzła (np. `plan.md`).
- **R4. Brak dynamicznego planowania workflow.** Graf pochodzi z configu. Rozgałęzienia też są w configu (np. `on: gate.fail → węzeł`), a nie są wymyślane w trakcie przebiegu.

**Napięcie z harnessami.** Harnessy same rozwijają orchestrację (podagenci w Claude, agenci w OpenCode, tryby planowania). Granica wygląda tak:
- podagenci **wewnątrz jednego węzła** są dozwoleni: to decyzja harnessu, mierzona jako całość węzła;
- **kolejność kroków, bramki i polityki** zawsze należą do jig. Gdyby workflow prowadził główny agent harnessu, proces byłby losowy i przypięty do jednego harnessu, bramki dałoby się obejść, nie dałoby się użyć różnych harnessów w różnych krokach, a pomiar ograniczałby się do tego, co pokazuje harness.

### 5.2 Przepływ pracy z jig

```
1. szablon       mikrokernel = szablon workflowu (szkielet slotów + domyślne węzły)
2. config        operator wybiera config każdego kroku: harness, model, artefakty, narzędzia,
                 uprawnienia, bramki. Tracing jest zawsze włączony i nie jest opcją
3. dry run       jig sprawdza, czy config da się zastosować na TEJ maszynie (bez tokenów)
                 ├─ OK → 4
                 └─ problem → raport: co nie działa, skąd to zainstalować (z manifestu),
                    sugerowana komenda. Naprawa należy do operatora/środowiska, nie do jig
4. przebieg      dla każdego kroku hermetyczne środowisko etapu → sesja ACP → bramki → handoff
5. pomiar        liczby z kernela (ACP, bramki, kroki po etapie) i z proxy MCP (wywołania narzędzi)
```

**jig nie instaluje** narzędzi, serwerów MCP ani harnessów. Instalacja należy do środowiska: menedżera pakietów projektu, devcontainera, obrazu Dockera albo firmowego menedżera artefaktów, jeśli jest używany (np. aart-cli). jig **weryfikuje**, że config jest wykonalny, i **wskazuje** źródło instalacji (komenda albo nazwa źródła z manifestu). **jig nie ma zależności od żadnego menedżera artefaktów** i działa bez nich.

**Co sprawdza dry run** (wszystko bez promptu, czyli bez tokenów; potwierdzone w spike'u, sekcja 11.2):
- harness: obecny, w przypiętej wersji, zalogowany (ACP `initialize` + stan autoryzacji);
- sesja hermetyczna da się otworzyć z izolowanym configiem (`session/new` z profilem etapu);
- proxy MCP: harness się z nim łączy i pobiera listę narzędzi; każdy upstream startuje i ma zadeklarowane narzędzia (`initialize` + `tools/list`);
- wymagane CLI (lintery, testy) są dostępne w wymaganych wersjach, a wykryte wersje trafiają do fingerprintu;
- poświadczenia: referencje dają się rozwiązać (np. wpis w Keychain istnieje), bez odczytu wartości do jig;
- polityki blokujące: managed settings harnessów, osiągalność zdalnych MCP, opcjonalnie polityka firmowego menedżera artefaktów, jeśli jest używany.

### 5.3 Hermetyczny etap i proxy MCP

Skoro szukamy najlepszej konfiguracji, **kontekst agenta nie może zawierać niczego spoza configu**. Pomiar to potwierdził: domyślnie Claude startował z 21,6k tokenów kontekstu, a w trybie hermetycznym z 13,7k. Różnica 7,9k (36%) to artefakty użytkownika (pluginy, skille, MCP), których nie ma w configu fabryki. To byłby confounder w każdym eksperymencie.

```
kontekst etapu = rdzeń harnessu (stały dla wersji, w fingerprincie)
               + artefakty zadeklarowane dla etapu
               + nic więcej
```

- **Worktree per etap,** utworzony z commita poprzedniego etapu. Commit jest handoffem. Worktree zostaje po przebiegu, więc etap można obejrzeć i odtworzyć ręcznie. Wyrenderowane pliki trafiają do `.git/info/exclude`.
- **Izolowany config harnessu** (`.jig/home/` w worktree) zawiera tylko poświadczenia plus artefakty etapu. Mechanizmy per harness są w sekcji 11.2.
- **Minimalny kontekst:** ścieżka projektu + narzędzia etapu + uprawnienia etapu + proza etapu + handoff.
- **Proxy MCP jig** jest komponowane dynamicznie z configu etapu. Uruchamia serwery upstream w dowolnym języku (stdio: Python, Go, Java, Docker; albo zdalny HTTP), wystawia tylko dozwolone narzędzia jako `<serwer>__<narzędzie>` i liczy każde wywołanie (serwer, narzędzie, czas, status, rozmiar odpowiedzi w bajtach). Źródłem definicji serwerów jest domyślnie wpis w `factory.yaml` (komenda, argumenty, referencje do sekretów). Opcjonalne adaptery katalogu mogą importować definicje z istniejących configów harnessów (jako źródło, nie ładowane przez harness) albo z zewnętrznego menedżera artefaktów (np. aart-cli). Adapter jest rozszerzeniem, a nie zależnością kernela.
- **Dlaczego proxy, a nie natywny config MCP harnessu:**
  - jeden, niezależny od harnessu sposób grupowania narzędzi dla etapu (cztery harnessy mają cztery formaty configu MCP);
  - dokładny tracing po nazwie narzędzia (w ACP wywołania MCP są widoczne tylko jako `other`/`execute`);
  - allowlista i budżety per etap;
  - sekrety trafiają tylko do procesu upstreamu, nigdy do agenta;
  - jedno logowanie OAuth dla wszystkich harnessów (OpenCode w trybie ACP nie obsługuje OAuth dla MCP).

  Alternatywa na później: MCP-over-ACP (Claude i Codex zgłaszają `mcpCapabilities.acp`, OpenCode nie), czyli to samo bez osobnego procesu.
- **Kroki poza agentem** (bramki, checki po etapie) uruchamia i traceuje sam kernel, bez MCP.
- **Sekrety jako referencje:** worktree i config zawierają tylko `ref:…`. Wartość rozwiązuje proxy przy starcie upstreamu z wbudowanego magazynu (systemowy keychain, zmienne środowiskowe, później vault). Poświadczenia ustawia się raz na maszynę i serwis, nie per etap.
- **Strażnik kontekstu:** jig zna oczekiwany rozmiar kontekstu startowego (`usage_update.used`) dla danego fingerprintu. Odchylenie ponad próg oznacza flagę „kontekst zanieczyszczony” i wyłączenie przebiegu z porównań. Działa bez czytania treści.

### 5.4 Szablon pluginu: atrybuty

Oprócz piramidy poteto i etapów z Visdom szablon przejmuje kilka pomysłów z publicznie opisanych fabryk (StrongDM, OpenAI harness engineering). Wszystkie mieszczą się w obecnym designie i nie wymagają zmian w kernelu.

| Atrybut | Wartości | Po co |
|---|---|---|
| `kind` | context · tool · check · env · renderer · outcome | który kontrakt kernela implementuje plugin |
| `determinism` | deterministic · stochastic | czujniki losowe (LLM-judge, review innym agentem) wymagają powtórzeń, a ich wyniki są raportowane z rozrzutem |
| `visibility` | agent · gate · hidden | `agent`: agent może go wywołać przez proxy MCP; `gate`: agent widzi wynik po turze; `hidden`: agent nie widzi ani treści, ani wyniku |
| `trigger` | on_edit · on_turn_end · on_stage_end · post_merge · scheduled | kiedy plugin działa |
| `role` | block · warn · shadow | wpływ na przebieg (F9) |
| `emits` | nazwy metryk | jedyne, co plugin oddaje do telemetrii |

- **Ukryte czujniki** (`visibility: hidden`, za StrongDM: scenariusze trzymane poza repo jak zbiór holdout) to odpowiednik zbioru testowego w ML. Agent nie może się dopasować do bramki, której nie widzi. Pliki takiego checku leżą poza worktree etapu.
- **Cyfrowe bliźniaki usług** (plugin `kind: env`, za StrongDM): zachowująca się jak prawdziwa atrapa usługi (Jira, Okta, Spark History Server…). Proxy MCP kieruje do niej ten sam serwer upstream, więc agent widzi identyczne narzędzia, a przebieg w laboratorium jest powtarzalny i nie dotyka prawdziwych systemów.
- **Renderer feedbacku** (`kind: renderer`, za OpenAI: komunikaty lintera uczą agenta, jak naprawić błąd): ten sam wynik checku można podać jako surowy output, jako wskazówkę naprawy albo jako top-N. Wariant renderera to zmienna eksperymentu.
- **Zadania cykliczne** (`trigger: scheduled`, za OpenAI „doc gardening”): to zwykłe workflowy na tym samym kernelu, uruchamiane według harmonogramu, a nie osobny mechanizm. Przykład: promocja reguły w dół piramidy. Zadanie liczy, jak często agent łamie regułę z prozy, i proponuje A/B z regułą jako checkiem.

Przykład manifestu:

```yaml
id: eslint
version: 9.12.0
kind: check
slots: [deterministic.lint]
determinism: deterministic
requires: [{ bin: eslint, version: ">=9 <10", hint: "bun add -d eslint@9" }]
run: { cmd: [eslint, --format, json, "{files}"], timeout_ms: 60000 }
output: { format: eslint-json }          # sarif | eslint-json | junit | exit-code | json-metrics
emits: [findings_total, findings_by_rule, files_checked, ms]
defaults: { trigger: on_turn_end, role: block, visibility: gate, renderer: fix_hint }
params: { max_warnings: { type: integer, default: 0 } }   # przestrzeń hiperparametrów
```

## 6. Wymagania funkcjonalne

### Config
- F1. `factory.yaml` opisuje: szkielet, kontekst, sloty i pluginy, workflow (węzły, krawędzie, bramki), eksperymenty.
- F2. Każdy slot przyjmuje `plugin: identity`.
- F3. Manifest pluginu (YAML): id, wersja, `requires` (wymagania środowiska, np. `eslint>=9`), wskazanie źródła instalacji (np. współrzędne aart-cli albo komenda do pokazania operatorowi), komenda, `applies_to`, format wyników (SARIF lub liczby). jig niczego nie instaluje.
- F4. Walidacja configu schematem (JSON Schema) i `jig plan`, który pokazuje rozwiązany config i fingerprint.
- F4a. **Dry run** (`jig check`): weryfikacja wykonalności configu na tej maszynie bez zużycia tokenów (sekcja 5.2). Dla każdego problemu: co nie działa, źródło instalacji, sugerowana komenda. Przebieg nie startuje, dopóki dry run nie przejdzie.
- F4b. Tracing jest zawsze włączony i nie jest opcją configu.
- F5. **Fingerprint** to hash rozwiązanego configu, wersji pluginów, harnessu, adaptera, modelu i serwerów MCP.

### Wykonanie
- F6. Każdy węzeł to sesja ACP otwarta przez kernel, z serwerami MCP przekazanymi w `session/new`.
- F7. Kernel odpowiada na `session/request_permission` zgodnie z polityką węzła (allow/deny per rodzaj narzędzia) i to rejestruje.
- F8. Po każdej turze bramka (deterministyczne pluginy). Przy `fail` feedback wraca jako kolejny prompt, do `max_rounds`.
- F9. Role checków: `block` (bramka), `warn` (feedback bez blokady), `shadow` (tylko pomiar).
- F9a. Widoczność checków: `agent`, `gate`, `hidden` (sekcja 5.4). Dane checku `hidden` nie trafiają do worktree etapu.
- F9b. Czujniki `stochastic` są uruchamiane wielokrotnie (parametr `repeats`), a raport pokazuje rozrzut.
- F10. Wymagania użycia narzędzi per węzeł: `require` (narzędzie musi zostać użyte) i `budget` (limit wywołań danego rodzaju).
- F11. **Hermetyczny etap** (sekcja 5.3): worktree per etap (z commita poprzedniego etapu, zostaje po przebiegu) albo kontener w laboratorium; izolowany config harnessu (tylko poświadczenia + artefakty etapu).
- F11a. Proxy MCP komponowane per etap z configu: upstreamy w dowolnym języku, allowlista narzędzi, tracing każdego wywołania, sekrety tylko jako referencje.
- F11b. Strażnik kontekstu: porównanie kontekstu startowego z oczekiwanym dla fingerprintu; przebiegi z zanieczyszczonym kontekstem nie wchodzą do porównań.
- F12. Przypisanie sesja ↔ węzeł ↔ przebieg ↔ wariant dla każdego zdarzenia.
- F12a. Adapter harnessu renderuje slot `prose` (CLAUDE.md vs AGENTS.md vs system prompt) i politykę uprawnień (tryb sesji vs plik configu) w natywnej formie harnessu (sekcja 11.1).
- F12b. Szybki feedback w trakcie tury przez `_session/steering`, gdy harness go zgłasza, a w przeciwnym razie feedback po turze.
- F12c. Kernel normalizuje wynik węzła (np. „zablokowany przez politykę”) niezależnie od `stopReason` harnessu.

### Pomiar
- F13. Rejestrator zapisuje **tylko liczby i identyfikatory**: rodzaje i statusy wywołań narzędzi, nazwy narzędzi jig, tokeny, koszt, czasy, rundy, wyniki bramek (liczba findings per reguła), decyzje uprawnień, `stopReason`.
- F14. Wynik zadania: PR, merge lub revert w ciągu N dni (etykiety opóźnione).
- F15. Metryki zdrowia repo w czasie: liczba `eslint-disable`, `@ts-ignore`, zakazanych wzorców itp.
- F16. Raport per przebieg, węzeł i wariant (`jig report`).
- F17. Test „braku treści” w CI: telemetria nie może zawierać kodu, ścieżek ani outputu narzędzi.

### Eksperymenty
- F18. `experiments:` w configu: warianty jako nadpisania configu bazowego (A/B, ablacja przez `identity`, porównanie harnessów).
- F19. Tryb shadow: check liczony bez wpływu na agenta (ablacja kontrfaktyczna bez ponownego uruchamiania).
- F20. Benchmark z historii repo: zadania odtworzone z historycznych PR-ów (kapsuła = ticket, SHA bazowy, obraz środowiska).
- F21. Porównanie wariantów na tych samych zadaniach (pary), z przedziałami ufności, nie samymi średnimi.

### Laboratorium
- F22. Zdalne runnery (Docker / ssh, później chmura) wykonują kapsuły z wybranym wariantem.
- F23. Kapsuła zawiera wskaźniki, nie treść: ticket id, SHA, hash lockfile, obraz, fingerprint, flaga `replayable`.

## 7. Wymagania niefunkcjonalne

- NF1. **Prywatność:** zero treści w telemetrii (F13, F17). Treść (np. błędy kompilatora) trafia wyłącznie do agenta.
- NF2. **Niezależność od harnessu:** jedyny kontrakt z harnessem to ACP + MCP. Różnice harnessów są zamknięte w tabeli możliwości (capability matrix).
- NF3. **Powtarzalność:** przypięte wersje harnessów, adapterów i pluginów. Brak auto-aktualizacji (OpenCode domyślnie aktualizuje pluginy co 24 h, trzeba to wyłączyć).
- NF4. **Lokalność danych:** telemetria lokalnie (JSONL → DuckDB/Parquet). Wysyłka do porównań między użytkownikami opt-in i tylko w postaci zagregowanych liczb. **Serwer telemetrii jig (koordynator laboratorium) jest całkowicie osobny:** własny kontrakt i własny kod, bez zależności od innych systemów telemetrii (np. aart-cli-telemetry-server).
- NF7. **Brak twardych zależności od narzędzi zewnętrznych** poza harnessami i git. Integracje (menedżery artefaktów, vaulty, OTLP) są opcjonalnymi rozszerzeniami.
- NF5. **Niewidoczność dla developera:** narzut kernela pomijalny wobec czasu agenta i testów.
- NF6. **Stack:** TypeScript + Bun, dystrybucja jako jedna binarka. Analiza opcjonalnie w Pythonie na tych samych plikach.

## 8. Architektura

```
 factory.yaml ──► jig plan (walidacja, fingerprint)
                     │
 ┌───────────────────▼──────────────────────────────────────────┐
 │ KERNEL                                                       │
 │  workflow engine (graf z YAML, stan w SQLite; ew. XState)    │
 │  ACP client ── per węzeł: session/new(cwd, mcpServers)       │
 │  polityka uprawnień · bramki (pluginy) · feedback loop       │
 │  rejestrator (same liczby) ──► telemetry.jsonl / DuckDB      │
 └───────┬───────────────────────────────┬──────────────────────┘
         │ ACP (stdio JSON-RPC)          │ uruchamia
         ▼                               ▼
  OpenCode v2 · claude-agent-acp ·   serwer MCP jig (per sesja)
  codex-acp · agy acp           narzędzia fabryki, liczone u nas
         │
         └─ wbudowane narzędzia harnessu (widoczne jako ACP tool_call kind/status)

 laboratorium: te same komponenty na zdalnych runnerach + kapsuły
 analiza: jig report (SQL na DuckDB) · opcjonalnie notebooki Python
```

Silnik workflow: własny runner albo XState. Bez LangGraph, bo nie widzi wnętrza harnessu, a jego tracing zapisuje treść. Temporal lub Restate dopiero przy dużej skali laboratorium. Herdr (`hc`) jest opcjonalnym runtime'em i podglądem dla człowieka, nie fundamentem.

## 9. Przykład `factory.yaml` (kierunkowy)

```yaml
skeleton: ts-app@v1
context: { language: typescript, framework: react, architecture: { main_renderer_split: true } }

slots:
  deterministic:
    types:      { plugin: tsc@5, strict: true }
    lint:       { plugin: eslint@9, config: strict.js, feedback: fix_hint }
    boundaries: { plugin: dependency-cruiser, rules: main-renderer.json }
    banned:     { plugin: banned-patterns, patterns: [useEffect, comments] }
  verification:
    tests:    { plugin: vitest }
    runtime:  { plugin: identity }
    property: { plugin: identity }
  prose:
    agents_md: { file: AGENTS.md }
    skills: [verification]

workflow:
  plan:
    harness: opencode@2.4.2
    tools: { mcp: [repo_map], allow_kinds: [read, search] }
  implement:
    harness: claude-agent-acp@0.113.0
    model: sonnet
    tools: { mcp: [check_file], allow_kinds: [read, edit, execute], require: [check_file], budget: { execute: 20 } }
    gate: [types, lint, banned]
    max_rounds: 3
  verify:
    harness: opencode@2.4.2
    gate: [tests]
  review:
    harness: codex-acp@2.12.1
    tools: { allow_kinds: [read] }

experiments:
  lint_ablation:
    variants:
      A: {}
      B: { slots.deterministic.lint.plugin: identity }
    tasks: benchmark/history-50
    repeats: 3
```

## 10. Schemat telemetrii (v0, z spike'u)

Każdy rekord: `ts, run, variant, fp, node, harness, source (kernel|mcp), span`, plus pola liczbowe zależne od `span`.

| span | pola |
|---|---|
| `node.start` / `node.end` | `agent_version`, `status`, `rounds`, `ms`, inwarianty (bool) |
| `turn` | `round`, `ms`, `stop_reason`, `tool_calls_by_kind`, `tool_calls_final` (kind:status), `permissions`, `usage` (tokeny), `usage_update` (used/size/cost) |
| `tool` (source=mcp) | `tool`, `ms`, liczby wyniku (np. `errors_in_file`) |
| `gate` | `slot`, `plugin`, `role`, `round`, `status`, `findings`, `ms` |
| `permission` | `decision`, `tool_kind` |

Przykład (z prawdziwego przebiegu):

```json
{"run":"r_mwz3uvwe_opencode","node":"implement","harness":"opencode","source":"kernel","span":"turn","round":1,"ms":12444,"stop_reason":"end_turn","tool_calls_by_kind":{"read":2,"edit":1,"other":1},"permissions":0,"usage":{"inputTokens":9235,"outputTokens":186,"totalTokens":37634,"cachedReadTokens":28160},"usage_update":{"used":9546,"size":200000,"cost":{"amount":0,"currency":"USD"}}}
```

## 11. Wyniki spike'u (2026-11-27)

**Scenariusz:** węzeł `implement` na repo z błędem typów. Kernel otwiera sesję ACP z serwerem MCP jig (`check_file`), agent naprawia błąd, bramka `tsc` decyduje, a inwariant pilnuje, żeby `math.ts` nie był zmieniony. Kod: `spike/orchestrator.ts`, `spike/mcp-server.ts`, `spike/report.ts`.

| Harness (wersja) | Wynik | Rundy | Czas | Wywołania ACP wg rodzaju | `check_file` (nasze MCP) | Tokeny | Koszt w `usage_update` |
|---|---|---|---|---|---|---|---|
| OpenCode v2 (2.4.2) | pass | 1 | 13 s | read 2, edit 1, other 1 | 1 | 37,6k | 0 (darmowy model) |
| Claude (adapter 0.113.0) | pass | 1 | 20 s | execute 1, other 2, edit 1 | 1 | 95,9k | $0.145 |
| Codex (adapter 2.12.1) | pass | 1 | 26 s | execute 4, think 1 | 1 | 79,8k | brak |
| OpenCode v2, wymuszona porażka 1. tury | pass | 2 | 21 s | read 2, edit 1, other 1 | 1 | 58,0k | 0 |
| Claude, tryb `default` (pyta o zgody) | pass | 1 | 8 s | read 2, other 2, edit 1 | 1 | 69,4k | $0.143 |
| Antigravity CLI (`agy` 1.5.18, gemini-3.8-flash) | pass | 1 | 21 s | other 6, read 2, edit 1 | 2 (sprawdził przed i po edycji) | 59,0k | brak |

**Potwierdzone:**
- ✅ Jeden klient ACP prowadzi trzy różne harnessy bez kodu specyficznego dla harnessu (poza komendą startową).
- ✅ Serwer MCP przekazany per sesja działa we wszystkich trzech, a jego wywołania liczymy po naszej stronie.
- ✅ Pętla bramka → feedback → poprawka (bramka `fail(1)` w r1, potem `pass` w r2).
- ✅ Polityka uprawnień: Claude w trybie `default` zapytał 2 razy (edit, MCP), kernel odpowiedział `allow_once` i zarejestrował to.
- ✅ Telemetria bez treści: automatyczny test nie znalazł kodu, ścieżek ani outputu kompilatora.
- ✅ Subskrypcje działają lokalnie (Claude Pro, ChatGPT Plus wykryte automatycznie).

**Wnioski projektowe ze spike'u:**
1. **Rodzaje narzędzi w ACP nie są spójne między harnessami.** Codex edytuje plik przez shell (`execute`), a nie `edit`. Narzędzia MCP raportowane są jako `other` albo `execute`. Wniosek: liczniki ACP służą tylko do porównań w obrębie jednego harnessu. Między harnessami porównujemy efekty (bramki, rundy, tokeny, czas, wynik), a nasze narzędzia liczymy wyłącznie po stronie MCP.
2. **Tokeny trzeba normalizować.** `totalTokens` zawiera odczyty z cache, a `usage_update.used` to stan okna kontekstu. Potrzebny jest wspólny model: input / output / cached / reasoning.
3. **Koszt raportuje tylko Claude**, nawet na subskrypcji (jako ekwiwalent API). Koszt w dolarach liczymy sami z tokenów i cennika.
4. **Domyślne uprawnienia się różnią:** OpenCode i Codex w domyślnym configu nie pytały wcale. Polityka uprawnień musi być ustawiana jawnie per harness (tryb sesji lub config harnessu), inaczej F7 nie działa.
5. **Wynik pojedynczego przebiegu niewiele mówi.** Wszystkie trzy harnessy rozwiązały trywialne zadanie. Różnice widać dopiero na benchmarku i przy powtórzeniach.

### 11.1 Spike, część 2: scenariusze brzegowe

Kod: `spike/checks.ts` (`bun spike/checks.ts <harness> [scenariusz...]`). Tanie ustawienia: Claude haiku/effort low, Codex reasoning low, OpenCode darmowy model.

| Scenariusz | OpenCode v2 | Claude | Codex | Antigravity CLI |
|---|---|---|---|---|
| **Proza:** który plik instrukcji trafia do kontekstu (AGENTS.md vs CLAUDE.md w repo) | AGENTS.md | **tylko CLAUDE.md** | AGENTS.md | AGENTS.md |
| **Steering** (`_session/steering` w trakcie tury) | `injected`, wykonane | `injected`, wykonane | `injected`, wykonane | ❌ brak (`Method not found`) |
| **Odmowa uprawnień** (`reject_once` na wszystko) | plik nietknięty, `stopReason: cancelled` | plik nietknięty, agent kończy `end_turn` | plik nietknięty, `stopReason: cancelled` | plik nietknięty, `end_turn` |
| Jak wymusić pytanie o zgodę | `opencode.json` w repo: `permission: {edit: ask, bash: ask}` | tryb sesji `default` | tryb sesji `read-only` (pyta o `execute`) | tryb `default` (pyta nawet w `auto`) |
| **Anulowanie** (`session/cancel`) | `cancelled` po 12 ms | `cancelled` po 19 ms | `cancelled` po 14 ms | `cancelled` po 6 ms |
| **2 sesje równolegle na 1 procesie** | ✅ | ✅ | ✅ | ✅ |
| **2. prompt do zajętej sesji** | błąd „active ACP prompt” | kolejkowany | kolejkowany | kolejkowany |
| Ładowanie configu użytkownika | config OpenCode | `settingSources: user, project, local` (jak TUI) | model i effort z `~/.codex/config.toml` | konto Google (Antigravity), modele Gemini + Claude + gpt-oss |

**Gemini → Antigravity CLI:** Gemini CLI 0.71.1 (`gemini --acp`) przechodzi handshake, ale nie ma steeringu, a bez klucza API lub płatnego planu nie otwiera sesji (od 18.06.2026 darmowy plan i Google One przeszły na Antigravity CLI). **Antigravity CLI (`agy acp`, 1.5.18) przyjmujemy jako harness Google:** natywne ACP, logowanie kontem Google, wszystkie scenariusze poza steeringiem przechodzą. Ma własną telemetrię (wyłączalną przez `--disable-telemetry`; w laboratorium warto ją wyłączać) i tryb `--process-per-session` do izolacji sesji.

**Wnioski z części 2:**
6. **Prozę trzeba renderować per harness.** Claude nie czyta AGENTS.md, a OpenCode i Codex nie czytają CLAUDE.md, gdy jest AGENTS.md. Slot `prose` w kernelu musi generować właściwy plik albo wstrzykiwać prozę przez prompt lub system prompt (Claude i Codex mają `sessionCapabilities.systemPrompt`).
7. **Steering działa na trzech głównych harnessach.** To daje szybki feedback w trakcie tury (np. wynik checku po edycji) bez natywnych hooków. To nie jest standard ACP, tylko rozszerzenie. Antigravity i Gemini go nie mają, więc fallback „feedback po turze” jest obowiązkowy.
8. **Semantyka odmowy się różni:** OpenCode i Codex kończą turę jako `cancelled`, Claude kontynuuje i kończy `end_turn`. Kernel musi normalizować wynik węzła („zablokowany przez politykę”) niezależnie od `stopReason`.
9. **Wymuszanie uprawnień jest specyficzne dla harnessu** (config pliku vs tryb sesji). To element tabeli możliwości i adaptera renderującego config.
10. **Kolejkowanie promptów się różni.** Kernel nie powinien na nim polegać: jedna tura na sesję naraz, a dodatkowe wiadomości tylko przez steering.
11. **Jeden proces ACP obsługuje wiele sesji równolegle,** więc warianty jednego eksperymentu mogą dzielić proces (z osobnymi `cwd`).

### 11.2 Spike, część 3: hermetyczny etap, proxy MCP, dry run

Kod: `spike/baseline.ts`, `spike/mcp-proxy.ts`, `spike/upstream_tracker.py`, `spike/proxytest.ts`, `spike/hooktest.ts`.

**Izolacja configu użytkownika** (kontekst startowy, prompt bez narzędzi):

| Harness | Mechanizm | Domyślnie | Hermetycznie | Logowanie | Znacznik w izolowanym configu widoczny |
|---|---|---|---|---|---|
| Claude | `session/new._meta.claudeCode.options.settingSources: []` + `extraArgs` (`strict-mcp-config`, `plugin-dir`, `settings`) | 21,6k | 13,7k | subskrypcja działa | n/d (wstrzyknięcie przez `plugin-dir`, patrz niżej) |
| Codex | `CODEX_HOME` = katalog z samym `auth.json` | 18,0k | 16,5k | subskrypcja działa | ✅ (`AGENTS.md`, `skills/`) |
| OpenCode v2 | `XDG_CONFIG_HOME` | 9,1k | 9,1k | działa | ✅ (`opencode/AGENTS.md`) |
| Antigravity | `--gemini-dir` | 9,5k | 9,5k | działa | ✅ (`GEMINI.md`/`AGENTS.md`) |

**Stabilność kontekstu startowego** (3 powtórzenia, hermetycznie): Claude 13 744–13 752, Codex 16 472 ×3, Antigravity 9 494–9 499, OpenCode 8 201 / 9 134 / 9 131. Strażnik kontekstu potrzebuje progu tolerancji (OpenCode miał jeden odstający pierwszy przebieg), nie równości.

**Selektywne wstrzykiwanie artefaktów** w trybie hermetycznym:
- Claude: plugin przez `--plugin-dir` (skill widoczny, hook z pluginu wykonany) i hook przez `--settings` (wykonany) ✅;
- Codex: skill przez `CODEX_HOME/skills` ✅. Hooków nie testowano.

**Proxy MCP** (upstream w Pythonie z 3 narzędziami, etap dopuszcza 2):

| | OpenCode v2 | Claude | Codex | Antigravity |
|---|---|---|---|---|
| Dry run bez tokenów: harness łączy się z proxy i pobiera narzędzia już przy `session/new` | ✅ 2 narzędzia | ✅ | ✅ | ✅ |
| Dozwolone narzędzie użyte, zliczone przez proxy | ✅ | ✅ | ✅ | ✅ |
| Niedozwolone narzędzie (`delete_issue`) niewidoczne dla agenta | ✅ | ✅ | ✅ | ✅ |
| Treść odpowiedzi upstreamu w telemetrii | brak | brak | brak | brak |

**Wnioski z części 3:**
12. **Hermetyczny etap jest wykonalny na wszystkich czterech harnessach z zachowaniem logowania,** z jednym wyjątkiem poniżej.
13. **Claude na subskrypcji przecieka skille synchronizowane z kontem claude.ai** (np. `dataviz`, z `~/.claude/plugins/synced`). `settingSources: []` ich nie odcina. Izolowany `CLAUDE_CONFIG_DIR` je odcina, ale traci logowanie (`Authentication required`), bo poświadczenia subskrypcji w Keychain są powiązane z domyślnym katalogiem configu. Opcje: klucz API (laboratorium; w pełni hermetyczne, także z `--bare`) albo `claude setup-token` + `CLAUDE_CODE_OAUTH_TOKEN` z izolowanym `CLAUDE_CONFIG_DIR` lokalnie (**do sprawdzenia**).
14. **Wbudowane skille Claude Code** (np. `code-review`, `security-review`, `claude-api`) należą do rdzenia harnessu: są stałe dla wersji i trafiają do fingerprintu. `--disable-slash-commands` wyłącza wszystkie skille (−3,6k), łącznie z wstrzykniętymi. To zmienna eksperymentu, a nie przeciek.
15. **Dry run bez tokenów obejmuje cały łańcuch** harness → proxy → upstream, bo wszystkie harnessy łączą się z MCP i pobierają listę narzędzi już przy `session/new`.
16. **aart-cli:** sekrety w macOS Keychain, zainstalowany MCP ma własny launcher, firmowa polityka w `/Library/Application Support/aart-cli/policy.json`. Na tej maszynie nie ma podłączonego rejestru, więc plan instalacji (`consume install --json` bez `--yes`) nie został sprawdzony end-to-end.

**Nadal niesprawdzone:**
- `claude setup-token` + izolowany `CLAUDE_CONFIG_DIR` (hermetyczny Claude na subskrypcji);
- hooki w Codexie, OpenCode i Antigravity w trybie hermetycznym;
- długie zadania: kompakcja, `max_tokens`, limity okna kontekstu (kosztowne, do zrobienia w M2 na prawdziwym zadaniu);
- działanie na zdalnym runnerze (Docker / ssh) z kluczami API.

## 12. Ryzyka

| Ryzyko | Wpływ | Mitigacja |
|---|---|---|
| Zbyt mała moc statystyczna eksperymentów | wnioski z szumu | benchmark z historii, pary, powtórzenia, przedziały ufności, raport „brak rozstrzygnięcia” |
| Koszty i limity subskrypcji w laboratorium | laboratorium staje | klucze API w laboratorium, budżety per eksperyment, tanie modele do wstępnej selekcji |
| Zasady Anthropic: logowanie claude.ai w produktach firm trzecich wymaga zgody | blokada dystrybucji z subskrypcją | w produkcie domyślnie klucze API; wcześnie wyjaśnić z Anthropic; sprawdzić zasady OpenAI i Google |
| Szybkie zmiany OpenCode v2, ACP v2 i adapterów | regresje, nieporównywalne wyniki | przypięte wersje w fingerprincie, testy kontraktowe na każdy harness |
| Niespójna semantyka zdarzeń między harnessami | błędne porównania | wnioski 1–2 z sekcji 11; tabela możliwości per harness |
| Goodhart (agent optymalizuje pod bramki) | lepsze metryki, gorszy kod | metryki wyniku (revert rate, merge), zadania hold-out, ukryte czujniki (`visibility: hidden`), metryki zdrowia repo |
| Rozjazd adapter ACP ↔ TUI | wyniki z laboratorium nie przenoszą się na zwykłą pracę | test zgodności configów; pomiar pasywny trybu interaktywnego jako punkt odniesienia |
| Zanieczyszczenie kontekstu artefaktami spoza configu (config użytkownika, skille z konta) | confounder w eksperymentach | hermetyczny etap (5.3), strażnik kontekstu, w laboratorium klucze API i pełna izolacja |

## 13. Plan (kamienie milowe)

| M | Zakres | Kryterium ukończenia |
|---|---|---|
| **M0** ✅ | spike: ACP × 3 harnessy, MCP per sesja, bramka, feedback, uprawnienia, telemetria bez treści | sekcja 11 |
| **M0.5** ✅ | spike część 2–3: steering, odmowy, równoległość, Antigravity, hermetyczny etap, proxy MCP, dry run bez tokenów | sekcje 11.1–11.2 |
| **M1** | szkielet `jig` (TS/Bun): schemat `factory.yaml`, `jig plan` + fingerprint, schemat telemetrii, normalizacja tokenów, **`jig check` (dry run)** | `jig check` raportuje wykonalność przykładu z sekcji 9 na 4 harnessach |
| **M2** | silnik workflow (wiele węzłów, krawędzie, `max_rounds`), hermetyczny etap (worktree per etap, izolowany config), proxy MCP, polityka uprawnień per harness, `require`/`budget`, strażnik kontekstu | 4-węzłowy workflow na OpenCode v2 end-to-end |
| **M3** | pluginy piramidy: tsc, eslint, dependency-cruiser, banned-patterns, vitest, `identity`; role block/warn/shadow; manifesty | ablacja `lint=identity` daje raport |
| **M4** | benchmark z historii repo (kapsuły) + `jig experiment` (A/B na parach) + `jig report` z przedziałami ufności | pierwszy A/B na ≥30 zadaniach |
| **M5** | laboratorium: runnery Docker/ssh, kolejka, budżety | eksperyment wykonany zdalnie bez maszyny operatora |
| **M6** | porównania między fabrykami (opt-in, zagregowane liczby), tryb interaktywny (pomiar pasywny) | dwie fabryki porównane w jednym raporcie |

## 14. Metryki sukcesu produktu

- **North star:** odsetek zadań zamkniętych przez fabrykę bez revertu w 14 dni, przy kosztach (tokeny, czas) nie gorszych niż baseline.
- Wspierające: rundy do zielonej bramki, koszt feedbacku (tokeny od pierwszego `fail` do `pass`), odsetek PR bez poprawek człowieka, trend metryk zdrowia repo.
- Produktowe: czas od instalacji do pierwszego raportu A/B; liczba eksperymentów, które dały rozstrzygnięcie.

## 15. Otwarte pytania

1. Własny runner czy XState jako silnik workflow (decyzja w M2)?
2. Jak definiować zadania benchmarku z historii (kryterium „zadanie rozwiązane” bez treści w telemetrii)?
3. Czy tryb interaktywny w v1 ma mieć choćby pasywny pomiar (git + logi sesji)?
4. Model dystrybucji: narzędzie open source, produkt, czy oba? Od tego zależy temat logowania subskrypcją.
5. Format wymiany do porównań między fabrykami (agregaty, anonimizacja fingerprintów).
6. Czy i kiedy dodać opcjonalny adapter katalogu dla aart-cli (nie jest wymagany; jig działa bez niego)?
7. Hermetyczny Claude na subskrypcji lokalnie: `setup-token` czy zaakceptować przeciek skilli z konta (mierzony strażnikiem)?
