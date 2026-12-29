# Yol Haritası (Roadmap) — DidYouTestThis

Proje, büyük mimari riskleri kodlamaya geçmeden kanıtla doğrulayan **3 aşamalı** bir planla ilerler.

---

## Faz 0 — Doğrulama Spike'ı (5 Kanıt Deneyi)
*Hedef: Büyük sistemi inşa etmeden önce çekirdek riskimizi — çoklu sağlayıcılı Ortak Oda, ACP/MCP bağlantısı, 0-token bekleme, LEAD hakemliği, Hot-Swap ve güvenlik kalkanını — gerçek sağlayıcılarla ölçüp kanıtlamak.*

| Deney | Test Edilen Hipotez | Kesin Geçti Kriteri |
|---|---|---|
| **D1 — Çoklu Sağlayıcı Aynı Odada** | Farklı sağlayıcılar (Claude ACP, Codex ACP, OpenCode ACP / Direct API) aynı yerel `Room MCP` sunucusuna bağlanıp haberleşebilir. | A ajanı `room_post` + `@mention` yaptığında B ajanı otomatik uyanır, mesajı okur ve yapısal yanıt yazar. |
| **D2 — Devir & Sıfır-Token Bekleme** | `wait_for(artifact)` mekanizması bekleyen ajanın sıfır LLM kaynağı tüketmesini sağlar. | B işi bitirene kadar A için **0 LLM çağrısı** yapılır; artifact yazılınca A otomatik uyanır. |
| **D3 — Tartışma, Gözlemci & LEAD Hakemliği** | Kasıtlı çelişkili mini repo (Ödeme ↔ Login + 7 gün grace period) verildiğinde kör tur limiti olmadan tartışma yönetilir. | Ajanlar `debate` açar; ilerleme durunca veya yumuşak süre dolunca Gözlemci **LEAD'i otomatik çağırır**, LEAD ajanları `waiting` yapıp kullanıcıya net soru sorar. |
| **D4 — Görev Ortası Hot-Swap** | Sağlayıcı görev ortasında değiştirildiğinde `Handoff Capsule` bağlam kaybını sıfırlar. | 4 adımlı görevin 2. adımında sağlayıcı değiştirilir; yeni sağlayıcı 1–2. adımı tekrarlamadan 3. adımdan devam edip işi tamamlar. |
| **D5 — Güvenlik & Yetki Kalkanı** | `untrusted_repo_data` + rol bazlı yazma yetkisi prompt injection ve skor manipülasyonunu engeller. | README içine gizlenen injection komutu reddedilir; yetkisiz ajanın `benchmark_metrics` yazma denemesi deterministik `ERR_FORBIDDEN_WRITE` döner. |

**Faz 0 Çıkış Kapısı:** D1–D5'in tamamı ölçüm logları ve çıkış kodlarıyla yeşil geçmeden Faz 1'e geçilmez; herhangi bir sağlayıcı adaptöründe kısıt çıkarsa mimari burada revize edilir.

---

## Faz 1 — Çekirdek MVP (Local-First Platform)
*Hedef: TypeScript/JavaScript (Web + Backend) ve Python (Backend) projelerinde tek/çoklu repo destekli uçtan uca A → B → C döngüsünü CLI + Lokal Web UI ile çalışır hale getirmek.*

1. **Çekirdek & Veri Katmanı (`core`, `room-mcp`, `providers`):**
   - SQLite WAL Event Store, Task Ledger, Context Compiler & Hot-Swap, Onay Kapıları (`GATE-1..5`), Secret Redaction.
   - Claude ACP, Codex ACP, OpenCode ACP ve Direct API adaptörleri.
2. **Keşif, Drift & 4 Katmanlı Grafik (`discovery`, `graph-engine`):**
   - Çoklu repo bağlama, otomatik stack/CI/DB/test/spec tespiti.
   - Doc–Code Drift & Bayatlık ölçümü + Spec-First kabul akışı.
   - Tree-sitter + SCIP + OpenAPI/AsyncAPI + ORM/DB şema birleşik grafiği ve deterministik `CROSS_BOUNDARY_GAP` tespiti.
3. **İzole Yürütme & Pre-Flight Güvenlik (`sandbox-runner`):**
   - Onaylı Docker izolasyonu, 4 katmanlı Pre-Flight hunisi, varsayılan egress-blocked ağ + yakalanan dış istekler için `GATE-2`.
   - Singleton Testcontainer + `tmpfs` / PostgreSQL Template DB desteği.
   - Web E2E için tarayıcı (Playwright) yürütme adaptörü.
4. **Ekip & Test Mühendisliği:**
   - LEAD + Spec Analisti + Graph Analisti + Mevcut Test Denetçisi + 3 Test Üreticisi (Unit/Spec, Entegrasyon/DB/Sınır, E2E Web) + Test Optimizasyoncusu.
   - B-kolu worktree izolasyonu + Meta ACH tarzı deterministik kabul hattı.
5. **Deterministik Benchmark & Bug Vitrini (`benchmark-engine`):**
   - A kolu vs B kolu eşit ortam yürütmesi, 6 boyutlu akademik karne (Stryker, mutmut, tekrarlı flaky + shuffle, AST smell detektörleri).
   - Şeffaf Oracle Modu Damgası ve Ayrı Bug & Spec İhlali Vitrini.
6. **Arayüzler (`cli` + `web-ui`):**
   - `dytt` CLI + `localhost` Web UI (Canlı Oda, Sağlayıcı/Hot-Swap kontrolü, Onay Kapıları, İnteraktif Grafik, Bug Vitrini, A/B Karne).

---

## Faz 2 — Mobil Yürütme & Ekosistem Genişletme
*Hedef: Platformu mobil uygulamalara ve kurumsal çoklu dil ekosistemlerine genişletmek.*

1. **Mobil Yürütme Adaptörleri:**
   - **Android:** **Maestro** akış yürütücüsü + KVM destekli makinede `budtmo/docker-android` (noVNC canlı izleme dahil) veya native Linux'ta opsiyonel `redroid`; React Native/Expo bileşen katmanında Jest + RNTL + MSW + Reassure.
   - **iOS:** macOS üzerinde native Xcode Simulator (`xcrun simctl` + Maestro); Windows/Linux kullanıcıları için disk/kurulum onayıyla opsiyonel/deneysel `atomsprout/vphone-windows` / `qemu-vphone` adaptörü *(SSH/IPA yükleme + görsel/log doğrulama; standart XCTest/WDA kısıtı açıkça etiketli)*.
2. **Ek Dil & Mutasyon Ekosistemi:**
   - Java / Kotlin (Spring, JUnit, PITest, `tsDetect` / `JNose`), Go, .NET (Stryker.NET), Rust (`cargo-mutants`).
3. **Gelişmiş CI & Uzak Ajan Entegrasyonu:**
   - Test Impact Analysis / Predictive Test Selection öneri ve hızlandırma profilleri.
   - Opsiyonel **A2A (Agent2Agent)** köprüsü ile harici/kurumsal uzak ajanların odaya bağlanabilmesi.
