# Sistem Mimarisi — DidYouTestThis

Bu doküman **DidYouTestThis** platformunun teknik bileşenlerini, modül sınırlarını, veri akışını, 4 katmanlı grafik motorunu ve izole yürütme (sandbox) altyapısını tanımlar.

---

## 1. Teknoloji Seçimi ve Monorepo Yapısı

**Çekirdek Stack:** **TypeScript (Node.js 22+ LTS)** monorepo (`pnpm` workspace).
- **Seçim Gerekçesi:** Resmi `@agentclientprotocol/*` adaptörleri (Claude, Codex, OpenCode), MCP TypeScript SDK, Tree-sitter Node/WASM bağlayıcıları, Playwright, SQLite ve React/Vite tabanlı Lokal Web UI aynı dilde ve birinci sınıf ekosistem desteğiyle çalışır.
- Hedef projeler hangi dilde olursa olsun (TS/JS, Python, Java, Go, Rust, Mobil) kendi izole sandbox/container ortamında yürütülür.

```text
DidYouTestThis/
├── docs/                        # Vizyon, gereksinim, mimari, protokol, benchmark ve roadmap
├── packages/
│   ├── core/                    # Event-Sourced Room Store (SQLite WAL), State Machine, Policy & Gates
│   ├── room-mcp/                # Yerel Room MCP Sunucusu (ajanların odaya bağlandığı ortak arayüz)
│   ├── providers/               # ACP adaptörleri (Claude, Codex, OpenCode) + Direct API runner + Hot-Swap
│   ├── discovery/               # Çoklu repo keşfi, stack/CI/DB tespiti, Doc-Code Drift ölçümü
│   ├── graph-engine/            # 4 Katmanlı Grafik (Tree-sitter + SCIP + Kontrat + DB/Event + Spec)
│   ├── sandbox-runner/          # Onaylı izolasyon (Docker/Egress Proxy/Worktree) & A/B yürütme
│   ├── benchmark-engine/        # %100 Deterministik 6 boyutlu A/B Benchmark, Mutation & Flaky motoru
│   ├── cli/                     # `dytt` komut satırı arayüzü ve yerel daemon yöneticisi
│   └── web-ui/                  # Localhost React/Vite paneli (Canlı Oda, Hot-Swap, Grafik, Bug Vitrini, Karne)
└── spikes/                      # Faz 0 doğrulama deneyleri (D1–D5)
```

---

## 2. Yüksek Seviyeli Sistem Mimarisi

```mermaid
flowchart TB
    subgraph UX["Kullanıcı Katmanı (Yerel)"]
        CLI["CLI (dytt)"]
        WebUI["Lokal Web UI (localhost)"]
    end

    subgraph ControlPlane["Kontrol Düzlemi (TypeScript — Deterministik Çekirdek)"]
        API["Yerel HTTP / WebSocket Daemon"]
        Store[("Event-Sourced Oda & Checkpoint Deposu\n(SQLite WAL + Artifact Dosyaları)")]
        Gates["Onay Kapıları & Güvenlik Politikası\n(GATE-1..5, Redaction, Write Scopes)"]
        Router["Oda Yönlendiricisi & İlerleme Gözlemcisi\n(handoff/wait, query, debate -> LEAD)"]
        Compiler["Context Compiler & Hot-Swap Motoru\n(Handoff Capsule)"]
        RoomMCP["Yerel Room MCP Sunucusu"]
    end

    subgraph Team["Ekip Katmanı (Çoklu Sağlayıcı: ACP / API)"]
        LEAD["LEAD"]
        Analysts["Salt-Okunur Analistler\n(Spec, Graph, Test Auditor)"]
        Builders["B-Kolu Üreticiler & Optimizasyoncu\n(Unit, Integration, E2E, Optimizer)"]
    end

    subgraph DeterministicEngines["Deterministik Analiz & Yürütme Motorları (0 LLM)"]
        Discovery["Keşif, Drift & 4-Katmanlı Grafik Motoru\n(Tree-sitter, SCIP, ORM/API/Event Parser)"]
        Sandbox["İzole Sandbox & Egress Bariyeri\n(Docker / Worktree / Testcontainers+tmpfs)"]
        Bench["6-Boyutlu A/B Benchmark & Bug Doğrulayıcı\n(Mutation, Flaky/Shuffle, Smell Detectors)"]
    end

    CLI <--> API
    WebUI <--> API
    API <--> Gates
    Gates <--> Store
    Router <--> Store
    Compiler <--> Store
    RoomMCP <--> Router
    RoomMCP <--> Gates

    LEAD <-->|ACP / API + Room MCP| RoomMCP
    Analysts <-->|ACP / API + Room MCP| RoomMCP
    Builders <-->|ACP / API + Room MCP| RoomMCP

    API --> Discovery
    API --> Sandbox
    Sandbox --> Bench
    Discovery --> Store
    Bench --> Store
```

---

## 3. 4 Katmanlı Birleşik Sistem Grafiği (`graph-engine`)

Doğrudan fonksiyon çağrısı olmayan servisler arası bağımlılıkları *(Ödeme ↔ Login)* yakalamak için tüm bağlı repolar ortak bir yerel grafik şemasında birleştirilir:

1. **Katman 1 — Kod & Sembol Grafiği:**
   - **Tree-sitter** ile hızlı çoklu dil AST çıkarımı (dosya, fonksiyon, sınıf, route, test bloğu).
   - **SCIP** (`scip-typescript`, `scip-python`, vb.) ile derleyici doğruluğunda dosya ve repo-aşırı sembol referansları.
2. **Katman 2 — Kontrat & Mesajlaşma Grafiği:**
   - OpenAPI / Swagger, AsyncAPI, GraphQL şemaları, REST/gRPC istemci–sunucu çağrıları ve mesaj kuyruğu topic'leri (Kafka/RabbitMQ/BullMQ/SQS) düğüm olarak modellenir.
3. **Katman 3 — Paylaşılan Veri & Durum Grafiği (Shared State / DB):**
   - SQL migration'ları, Prisma/Drizzle/SQLAlchemy/TypeORM modelleri, tablo okuma/yazma noktaları ve paylaşılan auth/JWT claim alanları düğümlere bağlanır.
4. **Katman 4 — Spec & Test İzlenebilirlik Grafiği:**
   - Spec Analisti'nin çıkardığı iş kuralları (`BR-*`), roller (`RBAC-*`) ve use case'ler (`UC-*`) ile mevcut test dosyaları arasındaki kapsam kenarları bağlanır.

**Deterministik Boşluk Tespiti Kuralı:**
- Bir veri/kontrat düğümüne (`table:subscriptions`, `topic:billing.updated`, `claim:plan_tier`) **en az iki ayrı modül/servis** biri *yazma (write/emit)* diğeri *okuma (read/consume)* kenarıyla bağlıysa, ancak bu iki ucu ortak sınayan hiçbir test kenarı yoksa → grafik motoru bunu kesin **Çapraz Sınır Boşluğu (`CROSS_BOUNDARY_GAP`)** olarak işaretler.

---

## 4. İzole Çalıştırma & Güvenlik Mimarisi (`sandbox-runner`)

### 4.1 A/B Çalışma Alanı İzolasyonu (Orijinal Repoya Sıfır Dokunma)
- Bağlı repolar yalnızca **salt-okunur (`:ro`)** okunur.
- Test koşuları için iki ayrı geçici izole kopya/worktree oluşturulur:
  - **Kopya A (Baseline):** Orijinal repo commit'inin birebir salt kopyası.
  - **Kopya B (Aday):** Yalnızca B-kolu ajanlarının test ve test-config dosyalarına yazabildiği izole çalışma kopyası *(uygulama kaynak dosyaları salt-okunur kilitlidir veya hash doğrulamasıyla değişmediği deterministik olarak garanti edilir)*.

### 4.2 Container & Egress Güvenliği
- **Bağımlılık Kurulum Fazı:** Yalnızca paket kayıtları (`registry.npmjs.org`, `pypi.org` vb.) whitelist'li yerel egress proxy üzerinden erişilebilir; container `--cap-drop ALL`, rootless kullanıcı, bellek/CPU/süre limitleriyle çalışır.
- **Test Yürütme Fazı:** Varsayılan olarak `--network none` (veya tüm dış istekleri yakalayıp engelleyen yerel proxy) ile çalışır. Engellenen her dış istek loglanır ve **GATE-2** üzerinden kullanıcıya sorulur.
- **Veritabanı Test İzolasyonu (Hibrit Altın Standart):**
  - **Singleton Testcontainer + `tmpfs` (RAM disk)** + destekleyen motorlarda (PostgreSQL) **Template Database (`CREATE DATABASE ... TEMPLATE`)** ile hem gerçek DB motoru hem saniye altı paralel izolasyon hedeflenir.
  - Uygulamanın mevcut testleri transaction rollback kullanıyorsa açık `commit()` / paralel bağlantı kör noktaları denetimde raporlanır.

### 4.3 Mobil Adaptör Mimarisi (Faz 2 Hazırlığı)
- Yürütme katmanı **Runner Adapter** arayüzüyle soyutlanır:
  - `web-playwright` *(Faz 1)*
  - `backend-docker` *(Faz 1)*
  - `mobile-android-maestro` *(Faz 2: Maestro + KVM varsa `budtmo/docker-android` + noVNC / native Linux'ta opsiyonel `redroid`)*
  - `mobile-ios` *(Faz 2: macOS'ta native Xcode Simulator `xcrun simctl` + Maestro; Windows/Linux'ta kullanıcı disk/kurulum onayına bağlı opsiyonel/deneysel `vphone-windows` / `qemu-vphone` adaptörü)*

---

## 5. Veri ve Kalıcılık Modeli (`core`)

Tüm oturum durumu yerel `.dytt/sessions/<session-id>/` altında tutulur:
- `room.db` **(SQLite WAL):** Append-only olay günlüğü (`events`), görev defterleri (`task_ledgers`), onay kayıtları (`approvals`), tartışma durumları (`debates`), ajan sağlayıcı atamaları (`provider_bindings`).
- `artifacts/`**:** Yapısal JSON/Markdown çıktılar (Keşif raporu, Drift raporu, 4 Katmanlı Grafik, Spec/BR listesi, A/B Benchmark JSON + HTML raporu, Bug Vitrini kanıt dosyaları: log, ekran görüntüsü, video, patch dosyaları).
- `secrets-redaction`: Veritabanına veya diske yazılan tüm log/mesajlarda `.env` değerleri ve yüksek entropili anahtar desenleri otomatik maskelenir.
