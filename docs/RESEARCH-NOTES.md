# Araştırma Notları & Somut Bulgular — DidYouTestThis

Bu doküman, projenin mimari ve metodolojik kararlarının dayandığı kodlama öncesi akademik makale, endüstri raporu ve açık kaynak GitHub repo bulgularını kalıcı referans olarak özetler.

---

## 1. Test Kalitesi, Oracle Problemi ve Mutation Testing

| Bulgu / Prensip | Kaynak | Somut Veri / Mimari Etkisi |
|---|---|---|
| **Code coverage tek başına kalite göstergesi değildir** | Inozemtseva & Holmes (*ICSE 2014*, Most Influential Paper) | 5 büyük Java projesi (724K LOC) ve 31.000 test setinde suite boyutu sabitlendiğinde statement/decision/MC-DC coverage'ın hata yakalamayla korelasyonu yalnızca **düşük–orta** çıktı. Coverage yalnızca teşhis aracı olarak kullanılır. |
| **Kod kendi doğrusunun ölçütü olamaz (Oracle Problem)** | Barr, Harman, McMinn, Shahbaz, Yoo (*IEEE TSE 2015*) · ISTQB v3.1 | Mevcut koddan test üreten araçlar mevcut bug'ları onaylayan *regression oracle* tuzağına düşer. **Spec-First Oracle** ayrımımızın temel dayanağıdır. |
| **Hedefli / Diff-bazlı Mutation Testing ölçeklenir ve gerçek bug yakalar** | Petrović, Ivanković, Fraser, Just — Google (*EMSE 2022*) | Milyonlarca mutantta diff-bazlı mutasyonun gerçek üretim hatalarıyla eşleştiği kanıtlandı; geliştirici geri bildirimlerinin ~%75'i faydalı bulundu. |
| **LLM + Mutation + Deterministik Filtre (Meta ACH)** | Meta *TestGen-LLM* (`arXiv:2402.09171`) & *ACH* (`arXiv:2501.12862`, FSE) | 10.795 Kotlin sınıfında 9.095 hedefli mutant ve 571 sertleştirme testi üretildi; eşdeğer mutant filtresi **0.95 precision / 0.96 recall**; deterministik filtreden geçen testlerin **%73'ü mühendisler tarafından kabul edildi**, %51'i ek coverage artışı getirdi. |
| **Doküman–Kod Kayması (Doc–Code Drift)** | Tan et al. (*EMSE 2022–2023*, `wesleytanws/DOCER`) · Aghajani et al. (*ICSE*) · De Michele & Tantithamthavorn (*APSEC 2026*) | Doküman sorunlarının ~%40'ı güncellik kaynaklı; 2026 çalışmasında ~30.000 AI PR'ın **%63'ünün** kodu değiştirip dokümanı güncellemediği ölçüldü. `GATE-3` drift ölçümümüzün dayanağıdır. |

**Referans Açık Kaynak Araçlar:** `stryker-mutator/stryker-js`, `boxed/mutmut`, `hcoles/pitest`, `sourcefrog/cargo-mutants`, `wesleytanws/DOCER`, `ryanwaits/drift`, `Dvorinka/docsync`, `FlorianBruniaux/ctxharness`.

---

## 2. Test Smells, Over-Mocking ve Flaky Testler

- **Test Smells Taksonomisi:** *Assertion Roulette, Eager Test, Mystery Guest, Sleepy Test, Conditional Test Logic, Sensitive Equality, Over-Mocking*.
  - Açık kaynak tespitçiler: `tsDetect` (*testsmells.org*), `JNose` (Java), `JetBrains-Research/PyNose` (Python), `SNUTS.js`, `eslint-plugin-testing-library`.
- **Over-Mocking ve Kırılganlık — Spadini et al. (*MSR 2017 / EMSE 2019*):** Aşırı mock kullanımı test–üretim kodu bağımlılığını artırır, refactoring'de kırılganlık yaratır ve **Mock Drift** nedeniyle sahte yeşil üretir; çekirdek domain mantığı yerine yalnızca dış sınırlar (ağ, DB, saat) izole edilmelidir.
- **Flaky Testler — Luo et al. (*FSE 2014*) & Parry et al. (*ACM TOSEM 2021*, 76 makale taraması):** Ana kök nedenler: Async/Concurrency, Test Order Dependency, I/O/Ağ/Kaynak sızıntısı, Zaman/Rastgelelik.
  - Açık kaynak araçlar: `uwplse/idflakies` (sıra karıştırma), `DeFlaker/DeFlaker`, `uwplse/nondex`.

---

## 3. Çapraz Repo / Servis Grafiği, Hızlandırma ve DB/Sandbox İzolasyonu

- **4 Katmanlı Grafik Bileşenleri:**
  - AST: `tree-sitter/tree-sitter` (*Codebase-Memory 2026*: 66 dilde düşük token maliyetli kod grafiği).
  - Sembol & Çoklu Repo: `scip-code/scip` (`scip-typescript`, `scip-python`, vb.).
  - Derin CPG: `joernio/joern`.
  - Paylaşılan DB & Asenkron Servis Bağımlılığı: *GMAT*, *Genfer & Zdun*, *Laigner et al. (PVLDB)*, *CLOTHO (Rahmani et al.)* — ORM/SQL/event topic taramasıyla Data Dependency Graph (DDG) ve döngü/ortak düğüm tespiti.
  - Kontrat Testi: `pact-foundation/pact-specification`, OpenAPI, AsyncAPI, `znsio/specmatic`.
  - Açık Kaynak Kod Bilgi Grafiği Örnekleri: `vitali87/code-graph-rag`, `Jakedismo/codegraph-rust`, `MRJR0101/CodeGraphX`.
- **Test Hızlandırma & Seçim:**
  - **Meta Predictive Test Selection** (Machalica et al., *ICSE-SEIP 2019*, `arXiv:1810.05286`): Bağımlı testlerin ~1/3'ünü çalıştırarak altyapı maliyetini **%50 düşürdü**, hatalı değişikliklerin **%99,9+'ını** yakaladı.
  - **Microsoft TIA**, `ekstazi/ekstazi`, STARTS.
- **DB İzolasyonu Benchmark Özeti:**
  - Transaction Rollback 80×–90× hızlıdır ancak açık `commit()`, `REQUIRES_NEW` ve paralel bağlantıları gizler.
  - **Hibrit Altın Standart:** Singleton Testcontainer + `tmpfs` (RAM disk) + PostgreSQL `CREATE DATABASE ... TEMPLATE`.
- **Yerel Güvenli Sandbox:** Devcontainer tek başına güvenlik sınırı değildir. Rootless Docker + `--read-only` + `--cap-drop ALL` + `--network none` (veya whitelist egress proxy) + opsiyonel `gVisor (runsc)` / `Bubblewrap (bwrap)`.
- **Mobil Çalıştırma Bulguları (`LivingTester` kayıtları + web araştırması):**
  - **Android:** Maestro + `budtmo/docker-android` (noVNC, KVM gerekli, emülatör başına 2 vCPU + 4–8 GB RAM) veya native Linux'ta `redroid/redroid` (WSL2'de standart kernel'da `binder`/`ashmem` kapalı olduğundan özel kernel ister).
  - **iOS:** macOS'ta native Xcode Simulator (`xcrun simctl` + Maestro). Windows/Linux'ta `atomsprout/vphone-windows`, `YahiaAngelo/qemu-vphone` ve Apple Silicon'da `Lakr233/vphone-cli` (`vresearch101` tabanlı); şifresiz `.ipa` yükleme ve SSH/CLI otomasyonu mevcut ancak ~150 GB disk ve erken PoC kısıtları nedeniyle standart XCTest/WebDriverAgent doğrudan uyumlu değil → Faz 2 opsiyonel adaptör.

---

## 4. Çoklu Sağlayıcı Ajan İletişimi, Blackboard ve Hot-Swap

- **Orkestratör Uzlaşısı:** Anthropic (*Building effective agents* & *Multi-agent research system*, çok ajanlı yapıda ~15× token uyarısı), OpenAI, Microsoft, Google ADK ortak ilkesi: *Ajan yönlendirir ve brief yazar; zorunlu kapılar ve kararlar deterministik kodla korunur.*
- **Blackboard / Ortak Oda Literatürü (2025–2026):**
  - **Salemi et al. (`arXiv:2510.01285`, 2026):** Blackboard mimarisi klasik Master–Slave'e göre görev başarısında **%13–%57** göreceli artış sağladı.
  - **LbMAS (arXiv, Temmuz 2025):** Genel Oda (Public) + Odaklanmış Alt-Konu (Private Thread) ayrımı.
  - **Governed Shared Memory (arXiv, Haziran 2026):** Scope, Time (supersession), Provenance, Propagation yönetimi.
  - **Terrarium (arXiv, Ekim 2025):** Ortak odada kısıtsız yazmanın dolaylı prompt injection yayma riski → rol bazlı yazma yetkisi + `untrusted_repo_data` zorunluluğu.
- **Protokol Katmanları:**
  - **Zed ACP (Agent Client Protocol — `github.com/agentclientprotocol/agent-client-protocol`):** JSON-RPC 2.0 over `stdio`; Claude (`@agentclientprotocol/claude-agent-acp`), Codex (`@agentclientprotocol/codex-acp`) ve OpenCode (`opencode acp`) için tek tip süreç kontrolü. *(IBM'in Agent Communication Protocol'ü ile karıştırılmamalıdır.)*
  - **MCP (Model Context Protocol):** Claude Agent SDK, OpenCode ve Codex CLI'ın tamamının yerel desteklediği ortak oda & araç katmanı.
  - **Google / Linux Foundation A2A (`a2a-protocol.org`):** Faz 2'de harici/uzak ajan entegrasyonu için.
- **Hot-Swap Deseni:** State vs. Context ayrımı + Event Sourcing / Checkpointing (LangGraph / Temporal deseni). Sağlayıcı oturumu geçicidir; kalıcı durum yerel SQLite Event Store + Task Ledger'da tutulur ve değişimde **Handoff Capsule** ile yeni sağlayıcıya aktarılır.

---

## 5. Rakip / Ekosistem Boşluk Özeti (Gap Analysis)

| Araç | Odak | Açık Boşluk (DidYouTestThis Konumu) |
|---|---|---|
| **Qodo Cover** | Çok dilli LLM unit test üretimi | İzole çalıştırma, çoklu repo DB/event çapraz grafiği, Spec-First oracle zorlaması ve A/B benchmark yok. |
| **Diffblue Cover** | Java bytecode otonom unit test | Yalnızca JVM; mevcut davranışı kopyalar (spec niyetini bilmez). |
| **Keploy** | Canlı trafik/DB kaydından API testi | Mevcut test denetimi, smell/flaky/CI optimizasyonu ve spec çelişki tespiti yok. |
| **SonarQube** | Statik SAST ve coverage kapısı | Test çalıştırmaz, üretmez, DB/CI hızlandırmaz, çapraz sınır boşluğu bulmaz. |
| **BuildPulse / Trunk** | CI flaky test analitiği ve karantina | Yalnızca flaky takibi yapar; kapsam, kalite, çapraz bağımlılık ve optimizasyon yoktur. |
