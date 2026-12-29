# Ajan Ekibi, Ortak Oda (Blackboard) ve Hot-Swap Protokolü — DidYouTestThis

Bu doküman, **LEAD** ve **Alt Ajanlar (Ekip)** arasındaki yetki sınırlarını, **Blackboard (Ortak Oda)** iletişim protokolünü, çoklu sağlayıcı (Claude Code, Codex, OpenCode, API) entegrasyonunu ve bağlam kayıpsız **Hot-Swap** mekanizmasını tanımlar.

---

## 1. Ekip Kadrosu ve Rol Bazlı Yetki Matrisi

Sistemde **1 LEAD**, **3 Salt-Okunur Analist**, **3 Uzman Test Üreticisi**, **1 Test Optimizasyoncusu** ve **1 Deterministik Motor (0 LLM)** yer alır:

| Rol ID | Rol Adı | Tipi | Okuma Kapsamı | Yazma Yetkisi |
|---|---|---|---|---|
| `lead` | **LEAD** *(Orkestratör & Kullanıcı Asistanı)* | LLM | Oda, tüm artifact'lar, deterministik raporlar | Oda kararları, brief/görev atama, kullanıcı onay talepleri. *(Kod yazmaz, PR/branch açmaz, metrik yazmaz.)* |
| `spec-analyst` | **Spec & Domain Analisti** | LLM | **Yalnızca** spec, PRD, ADR, karar dokümanları, kullanıcı cevapları *(uygulama koduna kör)* | `spec_rules` (BR-*, RBAC-*, UC-*, State Machine) artifact'ı |
| `graph-analyst` | **Sınır & İlişki Analisti** | Hibrit (Graph Motoru + LLM) | 4 katmanlı grafik, teknik imzalar, DB şeması, API/event kontratları | `boundary_findings` (Çapraz sınır boşlukları & risk haritası) |
| `suite-auditor` | **Mevcut Test Denetçisi** | Hibrit (Statik/Koşu Araçları + LLM) | Baseline test sonuçları, test dosyaları, CI config, test smell/flaky çıktıları | `audit_findings` (Test sağlığı, over-mocking, DB/CI darboğazları) |
| `gen-unit` | **Birim & İş Kuralı Test Üreticisi** | LLM | Spec kuralları (`BR-*`) + yalnızca teknik fonksiyon/tip imzaları | **Yalnızca B-kolu** birim/domain test dosyaları |
| `gen-integration` | **Entegrasyon, DB & Sınır Test Üreticisi** | LLM | Spec kuralları + `boundary_findings` + API/DB/Event kontratları | **Yalnızca B-kolu** entegrasyon/kontrat/DB test dosyaları |
| `gen-e2e` | **E2E & Kullanıcı Akışı Üreticisi (Web/Mobil)** | LLM | Use case'ler (`UC-*`) + UI route/ekran/erişilebilirlik kontratları | **Yalnızca B-kolu** Playwright / Maestro akış dosyaları |
| `test-optimizer` | **Test Optimizasyoncusu** | LLM | `audit_findings` + mevcut testler + DB/CI konfigürasyonları | **Yalnızca B-kolu** mevcut test & test-altyapı optimizasyonları |
| `engine` | **Yürütme & Benchmark Motoru** | **%100 Deterministik Kod** | Tüm izole kopyalar | `baseline_metrics`, `benchmark_metrics`, `verified_bugs` *(başka hiçbir rol bu tablolara yazamaz)* |

> **Not:** Hedef projenin dili/framework'ü değiştikçe yeni ajan tipi üretilmez; ilgili üreticiye o stack'in deterministik **Skill / Profil Paketi** (örn. `pytest`, `vitest`, `playwright`, `maestro`) yüklenir.

---

## 2. LEAD'in Yetki Sınırları

### Otonom Yapabilecekleri
- Bağlı repolarda salt-okunur keşif ve deterministik ön tarayıcıları başlatmak.
- Alt ajanlara yapısal görev brief'i yazmak, paralel/sıralı iş başlatmak ve bulguları sentezlemek.
- Oda Gözlemcisi tarafından çağrıldığında tartışmalara hakem olarak katılmak.
- Kullanıcıya tek bir akıl ve tutarlı dil olarak rapor, çelişki ve öneri sunmak.

### Onay Kapısına Tabi İşlemler
- `GATE-1` (ortam kurulumu), `GATE-2` (dış ağ/kaynak erişimi), `GATE-3` (eksik spec / drift), `GATE-4` (B-kolu test yazma/optimizasyon planı), `GATE-5` (bütçe sigortası).

### Kesin Yasakları (Kod Seviyesinde Engelli)
- Kullanıcının orijinal reposunda dosya değiştirmek, branch oluşturmak, commit atmak, **PR açmak veya push yapmak** *(LEAD yalnızca sonuçları, bulguları ve patch/dosyaları kullanıcıya gösterir)*.
- Üretim (production) kodunu değiştirmek.
- Benchmark skorunu veya geçti/kaldı kararını üretmek veya düzenlemek.

---

## 3. Ortak Oda (Blackboard) İletişim Protokolü

Ajanlar ve LEAD, yerel **Event-Sourced Oda** üzerinde iki alanla çalışır:
- **Genel Oda (Public Board):** Küresel durum, onaylı kararlar, spec/bug özetleri ve görev devirleri.
- **Odaklanmış Alt-Konular (Threads):** İki veya daha fazla uzman ajanın belirli bir kural/sınır üzerinde detay çözümlemesi (diğer ajanların bağlamını şişirmez).

### 3.1 Üç İletişim Modu (Her Mesaj Tartışma Değildir)
1. **Devir & Bekleme (`handoff` / `wait_for` — 0 Token):**
   - Bir ajan başka bir ajanın artifact'ına veya kullanıcı onayına bağımlıysa `wait_for(ref)` kaydı bırakır ve **uyku durumuna (`waiting`)** geçer.
   - Bağımlı olunan olay/artifact `room.db`'ye düştüğü an Oda Yönlendiricisi yalnızca bekleyen ajanı uyandırır.
2. **Tek Atışlık Sorgu (`query` → `answer`):**
   - Kısa, somut veri/kanıt sorusu *(örn. `gen-integration` → `@graph-analyst`: "`subscriptions` tablosunu hangi servisler okuyor?")*. Tek yanıtla kapanır.
3. **Tartışma (`debate`):**
   - Yalnızca somut bir çelişki veya teknik itiraz (`challenge`) oluştuğunda açılır.
   - Her tartışma zorunlu olarak `topic_id`, `evidence_refs[]` ve `conflict_summary` alanlarını taşır.

### 3.2 Kör Tur Limiti Yerine: İlerleme Gözlemcisi + LEAD Hakemliği
Tartışmalar sabit tur sayısıyla körlemesine kesilmez. Deterministik (0 LLM) **Oda Gözlemcisi** her tartışmayı iki sinyalle izler:
- **İlerleme / Kısır Döngü (Stall) Tespiti:** Yeni mesajlarda yeni dosya/kural/grafik/test kanıtı veya pozisyon değişikliği gelmeye devam ediyorsa tartışma serbestçe ilerler. Argümanlar tekrar etmeye başlar veya yeni kanıt üretilmezse **LEAD otomatik odaya davet edilir**.
- **Yumuşak Süre Eşiği (Soft Time Escalation):** Tartışma yapılandırılabilir süreyi (varsayılan örn. 2–3 dk) aşmasına rağmen kapanmadıysa tartışma öldürülmez; **LEAD hakem olarak girer** ve 3 karardan birini verir:
  1. `CONTINUE_WITH_FOCUS` — *"İlerleme var, şu spesifik noktaya odaklanıp devam edin."*
  2. `ARBITRATE` — *"Kanıtlar yeterli, nihai teknik karar: [Karar]."*
  3. `ESCALATE_TO_USER` — *"Ürün/iş kuralı belirsizliği — tartışmayı `waiting` moduna alıyorum, kullanıcıya soracağım."*

### 3.3 Oda Güvenliği
- **Rol Bazlı Yazma Yetkisi:** Room MCP her yazma çağrısında çağıran ajanın `role_id` değerini yetki tablosuyla denetler; yetkisiz yazma deterministik olarak reddedilir (`ERR_FORBIDDEN_WRITE`).
- **Güvenilmez Veri Karantinası (`untrusted_repo_data`):** Hedef repodan gelen README, yorum, issue ve test logları her zaman veri zarfı içinde etiketlenir; oda protokolü üzerinden komut/talimat olarak yürütülemez.

---

## 4. Çoklu Sağlayıcı Mimarisi (ACP + Room MCP)

Kullanıcı her rol için farklı sağlayıcı ve model seçebilir (ör. `lead = Claude Code`, `spec-analyst = OpenCode/Gemini`, `graph-analyst = Codex`, `test-optimizer = Ollama/DeepSeek`):

1. **Süreç Kontrol Katmanı — Zed ACP (Agent Client Protocol):**
   - JSON-RPC 2.0 over `stdio` üzerinden yerel CLI ajanlarını tek tip arayüzle başlatır, mesaj iletir, izin ister ve temizce sonlandırır:
     - Claude Code: `@agentclientprotocol/claude-agent-acp`
     - OpenAI Codex: `@agentclientprotocol/codex-acp`
     - OpenCode (75+ model geçidi): `opencode acp`
   - **Direct API Adaptörü:** CLI aboneliği yerine doğrudan API key (Anthropic, OpenAI, Gemini, OpenRouter, Ollama) kullananlar için aynı yaşam döngüsünü uygulayan yerel TypeScript adaptörü.
2. **Ortak Oda & Araç Katmanı — Yerel Room MCP Sunucusu:**
   - Tüm sağlayıcılar (Claude, Codex, OpenCode, Direct API) yerel `Room MCP` sunucusuna bağlanır.
   - Sağlanan çekirdek araçlar:
     - `room_read_board`, `room_read_thread`, `room_post`, `room_query`, `room_open_debate`
     - `task_checkpoint`, `task_wait_for`, `task_complete`
     - `artifact_read`, `artifact_write` *(rol yetki kapılı)*
     - `graph_query` *(4 katmanlı deterministik grafik sorgusu)*

---

## 5. Bağlam Kayıpsız Sağlayıcı Değişimi (Hot-Swap)

**Temel İlke:** Hiçbir ajanın hafızası Claude'un, Codex'in veya OpenCode'un kendi iç oturumunda tutulmaz. Sağlayıcı süreçleri **değiştirilebilir beyinler (ephemeral workers)** olarak yönetilir; tüm gerçek durum `room.db`'de yaşar.

### Görev Defteri (Task Ledger) Şeması
Her ajan anlamlı her adımda `task_checkpoint` ile kendi defterini günceller:
```json
{
  "role_id": "gen-integration",
  "task_id": "TASK-042",
  "status": "in_progress",
  "goal": "BR-14 (7 gün grace period) için Ödeme -> Login entegrasyon testini B-kolunda yaz",
  "completed_steps": [
    { "step": "DB subscriptions şeması ve auth.login middleware kontratı incelendi", "evidence": "graph://edge/billing-auth-14" },
    { "step": "Test fixture taslağı oluşturuldu", "evidence": "b-branch://tests/integration/grace-period.spec.ts" }
  ],
  "current_step": "Süresi 3 gün geçmiş abonelik için login 200 + uyarı banner assertion'ı ekleniyor",
  "remaining_steps": [
    "8. gün dolduğunda 403/redirect senaryosunu ekle",
    "Deterministik kabul koşusunu tetikle"
  ],
  "open_questions": []
}
```

### Hot-Swap Akışı
1. **Görev Ortasında Değişim (Mid-Task Swap):**
   - Eski sağlayıcı süreci ACP `cancel` / temiz sonlandırma ile durdurulur; son tamamlanan checkpoint kilitlenir.
   - **Context Compiler**, `room.db`'den **Handoff Capsule** derler: *(Genel Proje & Oracle Özeti + Onaylı Kararlar + Bu Rolün Task Ledger'ı [Yapılan / Şu Anki / Kalan] + İlgili Son Oda Mesajları)*.
   - Yeni sağlayıcı başlatılır, Handoff Capsule ile beslenir, aynı Room MCP'ye bağlanır ve kaldığı adımdan devam eder.
2. **Görev Dışında Değişim (Idle Swap):**
   - Yeni sağlayıcı bir sonraki görevde uyandığında **Genel Akış Özeti + Rol Notları + Karar Geçmişi** ile başlar.
