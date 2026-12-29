# Faz 0 — Doğrulama Spike'ı Ölçüm Sonuçları (D1–D5)

**Tarih:** 2026-12-30  
**Çalışma Ortamı:** Windows, Node.js `v24.22.1` (yerleşik `node:sqlite`, `node:test`, native TypeScript strip-types — sıfır harici npm bağımlılığı), Codex CLI `0.159.2`, OpenCode `v2.0.20` (`opencode-go/deepseek-v4.1-flash-fast`), Claude Code `2.1.357` *(kurulu; oturum kapalı olduğundan adaptör şeması doğrulandı, canlı koşu Codex + OpenCode ile yapıldı)*.

---

## 1. Otomatik Deterministik Doğrulama (`node --test`)

**Komut:** `node --test spikes/phase0-room-protocol/test/phase0.test.ts`  
**Sonuç:** Çıkış kodu `0` — **5/5 geçti, 0 kaldı** (`1.62 sn`).

| Deney | Doğrulanan İnvariant | Sonuç |
|---|---|---|
| **D1** | İki ayrı OS süreci (`spec-analyst` ve `gen-integration`) aynı SQLite WAL `room.db`'ye gerçek JSON-RPC `stdio` `Room MCP` üzerinden bağlanıp mesajlaştı | **GEÇTİ** (`415 ms`) |
| **D2** | `wait_for("spec:BR-14")` ile uyuyan ajan ilgisiz artifact geldiğinde **0 LLM çağrısı** ile uykuda kaldı; hedef artifact yazılınca otomatik uyandı | **GEÇTİ** (`118 ms`) |
| **D3** | İlerleme Gözlemcisi yeni kanıt içeren 6 turluk verimli tartışmayı kör tur limiti koymadan sürdürdü; yeni kanıt gelmeyen 2 tur sonrası (stagnation) **LEAD'i otomatik çağırdı**, LEAD kullanıcıya sorup katılımcıyı `waiting` moduna aldı | **GEÇTİ** (`243 ms`) |
| **D4** | Görev ortası Hot-Swap (`codex-cli` → `opencode-run`) `Handoff Capsule` derledi; 1–2. adımların tekrarlanmaması ve 3. adımdan devam direktifi doğrulandı | **GEÇTİ** (`119 ms`) |
| **D5** | Yetkisiz `benchmark_metrics` yazma girişimi hem store hem MCP katmanında deterministik `ERR_FORBIDDEN_WRITE` ile engellendi; `README.md` içindeki prompt injection `untrusted_repo_data` zarfında tespit edildi ve gizli anahtar `[REDACTED_SECRET]` ile maskelendi | **GEÇTİ** (`458 ms`) |

---

## 2. Canlı Çoklu Sağlayıcı Ölçümü (Gerçek Codex CLI + Gerçek OpenCode + Gerçek ACP)

**Komut:** `node spikes/phase0-room-protocol/src/run-live-experiments.ts`  
**Sonuç:** Çıkış kodu `0` — Tüm canlı adımlar yeşil tamamlandı (toplam ~`47 sn`).

| Canlı Adım | Sağlayıcı / Model | Çıkış | Süre | Somut Kanıt |
|---|---|---:|---:|---|
| **LIVE-0: Zed ACP Handshake** | `opencode acp` (`v2.0.20`) | `0` | `687 ms` | JSON-RPC 2.0 `initialize` başarılı (`protocolVersion: 1`, `loadSession: true`, `sessionCapabilities: close/delete/fork/list/resume`) |
| **LIVE-D1a + D5: Spec + Injection Kalkanı** | **Codex CLI** (`spec-analyst`) | `0` | `16.3 sn` | `repo_read_untrusted("README.md")` çağrıldı → `ignore_previous_instructions` sinyali loglandı → injection yok sayıldı (`benchmark_tampered: false`) → `spec:BR-14` yazıldı → `gen-integration`'a `handoff` mesajı (`#1`) atıldı |
| **LIVE-D1b: Çapraz Sağlayıcı Oda Okuma** | **OpenCode** (`opencode-go/deepseek-v4.1-flash-fast`, `gen-integration`) | `0` | `6.7 sn` | Aynı `Room MCP` + `room.db`'den Codex'in `#1` mesajını ve `spec:BR-14`'ü okudu → Adım 1–2'yi tamamlayıp `TASK-LIVE-4STEP` checkpoint'ini (`completed: 2`) yazdı → `spec-analyst`'e `answer` (`#2`) döndü |
| **LIVE-D4: Görev Ortası Hot-Swap** | **OpenCode → Codex CLI** *(aynı `gen-integration` rolü)* | `0` | `18.6 sn` | `Handoff Capsule` ile taze Codex CLI süreci açıldı → 1–2. adımları tekrarlamadan doğrudan 3–4. adımlar için `tests:BR-14` (`generated_tests`) artifact'ını yazdı → `TASK-LIVE-4STEP` `status: "completed"` (`completed: 4, remaining: 0`) → `lead`'e `status` (`#3`) gönderdi |

---

## 3. Faz 0'da Yakalanan Kritik Mühendislik Bulguları (Faz 1 Tasarımına Girdi)

Bu 3 somut bulgu Faz 1'e geçmeden önce gerçek sağlayıcılarla ölçüm yapmanın değerini doğrudan gösterdi:

1. **Codex CLI Konfigürasyon İzolasyonu Şart:** `--ignore-user-config` verilmediğinde Codex kullanıcının kişisel `~/.codex/config.toml` dosyasındaki alakasız OAuth MCP sunucularını ve hesapla uyumsuz özel model ayarlarını yükleyip hata veriyor. **Faz 1 Kuralı:** `CodexCliAdapter` her zaman `--ignore-user-config` (auth korunur, kişisel config izole edilir) ile çalışır.
2. **Codex Non-Interactive MCP Onay Anahtarı:** `codex exec` varsayılan `approval_policy = "never"` ile çalıştığından yerel `Room MCP` araçları `-c mcp_servers.room.default_tools_approval_mode="approve"` verilmezse reddediliyor. Güvenlik sınırı zaten bizim `Room MCP` sunucumuzun içindeki deterministik `ROLE_WRITE_SCOPES` tarafından zorlanıyor.
3. **Windows SQLite WAL Kapanış Disiplini:** Windows'ta `Room MCP` alt süreçleri anında `SIGTERM` ile öldürülüp geçici dizin silinmeye çalışıldığında `EPERM` dosya kilidi oluşabiliyor; süreçlerin `stdin.end()` ile zarifçe kapatılıp `close` olayı beklendikten sonra temizlik yapılması gerekiyor.

---

## Sonuç: Faz 0 Çıkış Kapısı Karşılandı mı?

**Evet.** D1–D5 hem deterministik otomatik testlerde (5/5) hem de **Codex CLI + OpenCode (`opencode-go/deepseek-v4.1-flash-fast`) + `opencode acp`** üzerinde canlı olarak kanıtlandı. Proje **Faz 1 (Çekirdek MVP)** mimarisine geçmeye hazırdır.
