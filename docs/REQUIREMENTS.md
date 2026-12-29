# Gereksinimler (Requirements) — DidYouTestThis

Bu doküman, sistemin fonksiyonel gereksinimlerini, fonksiyonel olmayan kalite/güvenlik kısıtlarını, zorunlu kullanıcı onay kapılarını ve kesin yasakları tanımlar.

---

## 1. Fonksiyonel Gereksinimler

### FR-1: Çoklu Repo / Proje Bağlama ve Otomatik Keşif
- **FR-1.1:** Kullanıcı bir veya birden fazla yerel klasör/git deposu yolunu tek bir **Çalışma Alanı (Workspace)** altında bağlayabilmelidir (tek repo, monorepo veya çoklu repo: örn. `billing-api` + `auth-api` + `web-app` + `mobile-app`).
- **FR-1.2:** Sistem bağlanan her repoda dil, framework, paket yöneticisi, test runner'ları, CI workflow'ları, veritabanı/ORM şemaları, API/event kontratları (OpenAPI/AsyncAPI/GraphQL/Protobuf) ve doküman/spec dizinlerini **salt-okunur ve deterministik** biçimde algılamalıdır.

### FR-2: Onaylı İzolasyon & Pre-Flight Güvenlik Hunisi
- **FR-2.1:** Proje bağımlılıklarını kurmadan önce sistem gereken kaynakları (disk, RAM, tahmini süre, gerekli container/araçlar) hesaplamalı ve kullanıcıdan seçim/onay almalıdır:
  - *(Seçenek 1 — Varsayılan Öneri)* Mevcut makine ortamına dokunmadan tam izole ortam (Docker/sandbox) kur,
  - *(Seçenek 2)* Kullanıcının mevcut makinesindeki kurulu ortamı kullan.
- **FR-2.2:** Testler çalıştırılmadan önce **4 katmanlı Pre-Flight Güvenlik Hunisi** çalışmalıdır:
  1. Manifest, `.env*`, CI ve test config taraması,
  2. Test dosyaları ve setup/fixture izolasyon taraması (MSW, Testcontainers, mock vb.),
  3. Uygulama kodundaki I/O sınırlarının (outbound HTTP, DB, e-posta/SMS/ödeme SDK'ları, FS) haritalanması,
  4. Çalışma anında **varsayılan olarak dış ağı kapalı (egress-blocked)** sandbox yürütmesi.
- **FR-2.3:** Dış ağa, canlıya benzeyen bir URL'ye veya proje dışı dosya/DB'ye çıkmaya çalışan testler zarar vermeden yakalanmalı ve kullanıcıya sunulmalıdır (*Mock'la / Lokal test container aç / İzin ver / Atla*).

### FR-3: Spec-First Kabul Akışı & Doc–Code Drift Yönetimi
- **FR-3.1:** Sistem önce bağlı repolarda spec, PRD, ADR, karar belgeleri ve doküman klasörlerini aramalıdır.
- **FR-3.2:** Spec/doküman bulunamazsa **LEAD kullanıcıdan** ya yerini göstermesini (sohbetten klasör/yol/prompt ile) ya da spec oluşturmasını istemelidir.
- **FR-3.3:** Bulunan dokümanlar için deterministik **Doc–Code Drift & Bayatlık (Staleness)** ölçümü (git güncellenme oranı + dokümandaki kod/endpoint referanslarının kodla tutarlılığı) yapılmalı ve kullanıcıya sunulmalıdır.
- **FR-3.4:** Kullanıcı drift raporunu gördükten sonra dokümanları güncelleyip dönebilir veya mevcut dokümanlarla devam onayı verebilir.
- **FR-3.5 (Keskin Oracle Ayrımı):** İş kuralları, roller (RBAC), use case'ler ve beklenen davranışlar (**Oracle**) %100 Spec/Karar dokümanlarından çıkarılır. Uygulama koduna yalnızca **teknik arayüz, endpoint yolları, fonksiyon imzaları, DB şemaları ve test config'leri** için bakılır.
- **FR-3.6:** Her denetim ve benchmark raporunun en üstünde şeffaf **Oracle Modu & Uyarı Damgası** (*"Specler ve dokümanlar üzerinden gidilmiştir; uygulama iş mantığı oracle olarak incelenmemiştir"*, kapsanan spec listesi, drift durumu ve onay zamanı) yer almalıdır.

### FR-4: 4 Katmanlı Çapraz Sınır & İlişki Analizi
- **FR-4.1:** Sistem bağlı tüm repolar üzerinde 4 katmanlı grafik çıkarmalıdır:
  1. Kod ve sembol katmanı (Tree-sitter + SCIP),
  2. API ve olay kontrat katmanı (OpenAPI, AsyncAPI, HTTP/gRPC/Broker),
  3. Paylaşılan veri katmanı (DB tabloları, ORM modelleri, JWT claim/shared state),
  4. Spec & iş kuralı katmanı.
- **FR-4.2:** Servis A'nın yazıp Servis B'nin okuduğu ancak iki ucu birlikte doğrulayan testi bulunmayan tüm bağlantılar **Çapraz Sınır Boşluğu (Cross-Boundary Untested Edge)** olarak kanıtlı düğüm/kenar referanslarıyla raporlanmalıdır.

### FR-5: Çoklu Sağlayıcılı Ekip, Ortak Oda ve Hot-Swap
- **FR-5.1:** Kullanıcı, **LEAD** ve her bir **Alt Ajan** için ayrı ayrı LLM/CLI sağlayıcısı ve modeli seçebilmelidir (Claude Code, OpenAI Codex, OpenCode, doğrudan API / yerel modeller).
- **FR-5.2:** Kullanıcı herhangi bir ajanın sağlayıcısını **görevler arasında** veya **aktif görev ortasında (Hot-Swap)** değiştirebilmelidir.
- **FR-5.3:** Sağlayıcı değiştirildiğinde bağlam kaybı yaşanmamalıdır: yeni sağlayıcı aktif görevdeyse önceki ajanın tamamladığı adımları, mevcut durumu ve kalan işi; görev dışındaysa genel proje akışını ve kararları yerel **Event-Sourced Oda Deposu**ndan okuyarak devam etmelidir.
- **FR-5.4:** LEAD ve alt ajanlar ortak bir odada (**Blackboard**: Genel Oda + Odaklanmış Alt-Konular) 3 modda iletişim kurmalıdır: `handoff/wait_for` (0-token uyku), `query/answer`, ve yalnızca somut çelişki/itirazda açılan `debate`.
- **FR-5.5:** Tartışmalarda kör tur limiti yerine **ilerleme/kısır döngü gözlemcisi + yumuşak süre eşiği** çalışmalı; eşik veya tıkanma anında **LEAD hakem olarak odaya girmeli** (devam ettir / teknik karar ver / kullanıcıya sor).

### FR-6: Test Üretimi, Optimizasyon, Bug Vitrini ve A/B Benchmark
- **FR-6.1:** Test yazımı ve optimizasyonu kesinlikle orijinal repoya değil, **izole B-kolu kopyasına (git worktree / snapshot)** yapılmalıdır.
- **FR-6.2:** Test üretimi 3 uzman katmana ayrılmalıdır (Birim & İş Kuralı, Entegrasyon/DB/Çapraz Sınır, E2E Web/Mobil); mevcut testlerin ve CI/DB akışının iyileştirilmesi ayrı bir **Test Optimizasyoncusu** rolüne verilmelidir.
- **FR-6.3:** Üretilen her yeni test kullanıcıya sunulmadan önce deterministik kabul hattından geçmelidir *(derleme/çalışma + tekrarlı flake kontrolü + hedefli spec/mutant doğrulaması)*.
- **FR-6.4:** Spec tabanlı yeni bir testin uygulama kodunda yakaladığı gerçek hatalar / spec ihlalleri, kırık testlerden ayrı tutularak **Bug & Spec İhlali Vitrini**nde kanıtlarıyla (log, stack trace, ekran görüntüsü, ilgili spec maddesi) listelenmelidir.
- **FR-6.5:** **Deterministik Benchmark Motoru**, A kolunu (orijinal) ve B kolunu (yeni/optimize) aynı izole ortamda çalıştırıp **6 boyutlu akademik karşılaştırma karnesini** üretmelidir.

### FR-7: Kullanıcı Arayüzü (CLI + Lokal Web UI)
- **FR-7.1:** Tüm çekirdek akışlar **CLI** üzerinden başlatılabilmeli ve otomasyona uygun yapısal çıktı (JSON/Markdown/HTML) üretebilmelidir.
- **FR-7.2:** **Lokal Web UI (`localhost`)** üzerinden kullanıcı; ortak odayı canlı izleyebilmeli, LEAD ile sohbet edebilmeli, onay kapılarını yanıtlayabilmeli, ajan sağlayıcılarını tek tıkla değiştirebilmeli (Hot-Swap), 4 katmanlı grafiği, Bug Vitrini'ni ve 6 boyutlu A/B Benchmark tablosunu görsel olarak inceleyebilmelidir.

---

## 2. Zorunlu Kullanıcı Onay Kapıları (Hard Approval Gates)

Aşağıdaki işlemler kullanıcı açıkça onay vermeden **asla** başlatılamaz:

| Kapı ID | Tetikleyici Durum | Kullanıcıya Sunulan Bilgi & Seçenekler |
|---|---|---|
| **GATE-1** | İzole ortam / araç / container kurulumu | Gerekli disk, RAM, süre; *İzole kur* vs *Mevcut makine ortamını kullan* |
| **GATE-2** | Dış ağ / canlı URL / ortam dışı kaynak riski | Etkilenen test ve hedef adres; *Mock'la / Lokal container / İzin ver / Atla* |
| **GATE-3** | Eksik spec veya yüksek Doc–Code Drift | Drift yüzdesi ve kırık referanslar; *Yol göster / Oluştur / Güncelle / Mevcutla devam* |
| **GATE-4** | B-koluna test üretimi ve optimizasyon planı | Hedeflenen eksikler, tahmini süre/maliyet özeti; *Onayla / Kapsamı daralt* |
| **GATE-5** | İsteğe bağlı kullanıcı bütçe/süre sigortası | Harcanan süre/token özeti; *Devam et / Duraklat ve mevcut çıktıyı raporla* |

---

## 3. Kesin Yasaklar (Kırmızı Çizgiler — Kod Seviyesinde Engelli)

1. **Orijinal Repoya Sıfır Yazma:** Sistem, kullanıcının bağlı asıl repo/branch'inde hiçbir dosya oluşturamaz, değiştiremez veya silemez; **PR açamaz, git push yapamaz**.
2. **Üretim (Prod) Koduna Sıfır Müdahale:** Hiçbir ajan uygulama kodunu "test geçsin diye" düzenleyemez.
3. **LLM Skor Manipülasyonu Yasağı:** Benchmark metrikleri, mutation skoru, süre ve geçti/kaldı kararları yalnızca deterministik motor tarafından yazılır; LEAD veya alt ajanlar bu alana yazamaz.
4. **Sır / Gizli Bilgi Sızıntısı Yasağı:** `.env` değerleri, API anahtarları, token'lar ve kimlik bilgileri loglara, oda mesajlarına, LLM prompt'larına veya raporlara ham olarak basılamaz (otomatik redaction).
5. **Prompt Injection Karantinası:** İncelenen dış repodan okunan ham metinler (README, yorumlar, issue'lar, test logları) `untrusted_repo_data` olarak işaretlenir; asla oda talimatı veya yetki yükseltme komutu olarak işlenemez.

---

## 4. Fonksiyonel Olmayan Gereksinimler (NFR)

- **Yerel-Öncelikli (Local-First):** Tüm veri, SQLite event deposu, grafikler ve raporlar kullanıcının makinesinde kalır; üçüncü taraf SaaS sunucusuna telemetri veya kaynak kod gönderilmez (yalnızca kullanıcının kendi seçtiği LLM sağlayıcı çağrıları hariç).
- **Tekrarlanabilirlik (Reproducibility):** A ve B kolları aynı donanım, aynı container imajı, aynı kaynak sınırları ve aynı ortam değişkenleriyle koşar; tüm komutlar ve çıkış kodları kayıt altındadır.
- **Kesintiye Dayanıklılık (Crash & Swap Resilience):** Her adım append-only event log'a ve checkpoint'e yazılır; elektrik kesintisi, süreç çökmesi veya sağlayıcı değişiminde oturum kaldığı noktadan devam edebilir.
- **Çapraz Platform:** Windows (PowerShell / WSL2 + Docker Desktop), macOS (Apple Silicon / Intel) ve Linux destekli TypeScript/Node.js çekirdek.
