# DidYouTestThis

**DidYouTestThis**, tekil, monorepo veya çoklu-repo yazılım projelerini kullanıcının kendi bilgisayarında (local-first) izole biçimde ayağa kaldırıp çalıştıran, **Spec-First** yaklaşımla test yeterliliğini ve çapraz servis sınırlarını denetleyen, mevcut test setini optimize edip eksikleri tamamlayan ve **Eski (A) vs Yeni/Optimize (B)** test setlerini **6 boyutlu akademik metriklerle** kanıtlı olarak karşılaştıran yerel bir test zekâsı ve denetim platformudur.

> **Proje Durumu:** Faz 0 (D1–D5) doğrulama spike'ı ve **Faz 1 Çekirdek MVP** (8 paket, CLI + Lokal Web UI, 14/14 otomatik test, sıfır harici npm bağımlılığı) tamamlandı.

---

## Hızlı Başlangıç (Yerel Kullanım — Node.js 24+)

```bash
# Tüm otomatik testleri çalıştır (Faz 0 + Faz 1)
npm test

# Yerel makinedeki AI CLI sağlayıcılarını ve Docker'ı denetle
npm run dytt -- providers

# Bir veya birden fazla repoyu salt-okunur tara (Pre-Flight, Doc-Code Drift, 4 Katmanlı Grafik)
npm run dytt -- scan /yol/billing-api /yol/auth-api

# Yerel Web UI panelini başlat (http://127.0.0.1:4317)
npm run dytt -- ui /yol/billing-api /yol/auth-api
```

---

## Temel Farkımız Nedir?

Mevcut araçlar parçalıdır: biri yalnızca statik kod tarar (SonarQube), biri yalnızca unit test üretir (Qodo/Diffblue), biri yalnızca flaky izler (BuildPulse/Trunk), biri yalnızca trafik kaydeder (Keploy). **DidYouTestThis** dört temel ilkeyi tek bir yerel platformda birleştirir:

1. **Onaylı İzolasyon & Gerçek Yürütme:** Kullanıcının makinesini bozmadan (onaylı sandbox/container ve varsayılan kapalı dış ağ bariyeriyle) projeyi gerçekten çalıştırır (Backend, DB, Web tarayıcı; Faz 2'de Mobil emülatör/simülatör).
2. **Spec-First Oracle & Drift Şeffaflığı:** *"Kod kendi doğrusunun ölçütü olamaz"* (ISTQB / Barr et al.) ilkesiyle iş kuralları **koddan değil** spec ve karar dokümanlarından çıkarılır. Her raporun tepesinde şeffaf **Oracle Modu Damgası** bulunur.
3. **4 Katmanlı Çapraz Sınır Grafiği:** Kod (Tree-sitter + SCIP) + Kontratlar (OpenAPI/AsyncAPI) + Paylaşılan Veri/DB/Event + Spec katmanlarını birleştirerek *Ödeme ↔ Login* gibi servisler arası gizli test boşluklarını deterministik olarak tespit eder.
4. **Çoklu Sağlayıcılı "Ortak Oda" & Kanıtlı A/B Benchmark:** LEAD ve uzman alt ajanlar farklı sağlayıcılarda (Claude Code, Codex, OpenCode, API/lokal modeller) aynı Blackboard odasında çalışır, görev ortasında bağlam kaybetmeden değiştirilebilir (**Hot-Swap**) ve ürettikleri sonuçlar **Deterministik Benchmark Motoru** tarafından eski test setiyle yan yana ölçülür.

---

## Dokümantasyon Haritası

| Doküman | İçerik |
|---|---|
| [docs/VISION.md](docs/VISION.md) | Ürün vizyonu, hedef kitle, uçtan uca A–B–C döngüsü ve kapsam sınırları |
| [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) | Fonksiyonel ve fonksiyonel olmayan gereksinimler, onay kapıları ve kırmızı çizgiler |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Teknik mimari (TypeScript monorepo, CLI + Lokal Web UI, 4 katmanlı grafik, sandbox, DB/CI) |
| [docs/AGENT-PROTOCOL.md](docs/AGENT-PROTOCOL.md) | LEAD ve Ekip rolleri, Blackboard Ortak Oda protokolü, ACP + Room MCP ve Hot-Swap tasarımı |
| [docs/BENCHMARK-SPEC.md](docs/BENCHMARK-SPEC.md) | 6 boyutlu akademik A/B Benchmark karnesi, Spec-First damgası ve Ayrı Bug Vitrini |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Faz 0 (5 kanıt deneyi), Faz 1 (MVP) ve Faz 2 (Mobil & Ekosistem genişletme) planı |
| [docs/RESEARCH-NOTES.md](docs/RESEARCH-NOTES.md) | Kodlama öncesi literatür, endüstri (Google/Meta/Microsoft) ve açık kaynak repo araştırma bulguları |
