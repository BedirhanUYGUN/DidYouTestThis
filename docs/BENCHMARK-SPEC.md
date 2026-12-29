# Benchmark Spesifikasyonu, Oracle Damgası ve Bug Vitrini — DidYouTestThis

Bu doküman, **Senaryo C (A Kolu vs B Kolu Karşılaştırması)** için tamamen deterministik ölçüm standartlarını, 6 boyutlu akademik benchmark karnesini, **Spec-First Şeffaflık Damgası**nı ve **Ayrı Bug Vitrini** sınıflandırma kurallarını tanımlar.

---

## 1. Şeffaflık & Oracle Modu Damgası (Zorunlu Üst Bilgi)

Üretilen her denetim raporu ve A/B Benchmark karnesi, okuyan kişinin hangi doğruluk ölçütüyle karşı karşıya olduğunu tek bakışta görmesi için aşağıdaki sabit damga bloğunu taşır:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ ORACLE MODU : Yalnızca Spec & Karar Dokümanları (Spec-First)            │
│ UYARI       : Uygulama iş mantığı oracle olarak incelenmemiştir;        │
│               koda yalnızca teknik arayüz/endpoint/şema için bakıldı.   │
│ KAYNAKLAR   : docs/billing-spec.md, docs/auth-adr.md (+2 kullanıcı notu)│
│ DRIFT DURUMU: %18 eski referans tespit edildi — Kullanıcı onayladı      │
│ ONAY KAYDI  : 2026-12-30T02:15Z (GATE-3 Onaylandı)                      │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Adil A/B Karşılaştırma Kuralları (Deterministik Motor)

A ve B kollarının kıyaslanabilmesi için **Benchmark Motoru (0 LLM)** şu şartları zorunlu kılar:
1. **Eşit Donanım & Container:** A (Orijinal) ve B (Optimize + Yeni) kolları aynı container imajı, aynı CPU/RAM sınırı, aynı DB sürümü ve aynı ortam değişkenleriyle **art arda** (paralel kaynak çekişmesi olmadan) çalıştırılır.
2. **Uygulama Kodu Hash Eşitliği:** Koşu öncesi ve sonrası her iki kolda da uygulama (production) kaynak dosyalarının SHA-256 hash'i birebir aynı olmalıdır. Aksi halde benchmark geçersiz (`INVALID_PROD_MODIFIED`) sayılır.
3. **Yeni Test Kabul Hattı (Meta ACH Disiplini):** B koluna eklenen her yeni test şu 3 deterministik kapıdan geçmeden benchmark'a dahil edilmez:
   - *(1) Derlenme / sözdizimi sağlamlığı*,
   - *(2) Flake kontrolü (N tekrarlı koşu — varsayılan 3–5 kez tutarlı sonuç)*,
   - *(3) Anlamlılık kanıtı (hedeflenen mutantı öldürmesi VEYA uygulama kodunda gerçek bir spec ihlalini deterministik olarak kırmızıya düşürmesi)*.

---

## 3. 6 Boyutlu Akademik Benchmark Karnesi (A Kolu vs B Kolu)

Sadece süre ve test sayısı yerine literatürün doğruladığı **6 objektif boyut** ölçülür:

| # | Boyut | Somut Metrikler | Deterministik Ölçüm Aracı / Yöntemi |
|---|---|---|---|
| **1** | **Hata Yakalama Gücü** | Mutation Score (%), Öldürülen / Hayatta Kalan Mutant Sayısı, Hedefli İş Kuralı Mutant Kill Oranı | Stryker (JS/TS), mutmut (Python), PITest (Java), cargo-mutants (Rust); büyük repolarda hedefli/diff-bazlı mutasyon |
| **2** | **Spec & Sınır Kapsamı** | Karşılanan İş Kuralı / Use Case Oranı (%), **Çapraz Sınır Kapsamı (%)**, Satır/Dal Coverage *(yalnızca teşhis amaçlı)* | 4 Katmanlı Grafik eşleştirmesi + Spec izlenebilirlik matrisi + native coverage (V8/c8, coverage.py) |
| **3** | **Hız & Verimlilik** | Toplam Süre (sn), Katman Bazlı Süre (Unit/Int/E2E), P95 Geri Bildirim Süresi, **Verim (Öldürülen Mutant / Dakika)** | Aynı izole ortamda tekrarlı zaman ölçümü *(örn. 5 dk → 7 dk ama verim 2.8× arttı; veya 5 dk → 3 dk)* |
| **4** | **Kararlılık (Güvenilirlik)** | Flaky Test Oranı (%), **Sıra Bağımlılığı (Order-Dependency) Sayısı** | N tekrarlı koşu + rastgele test sırası (`shuffle` / `idflakies` prensibi) |
| **5** | **Test Kodu Sağlığı** | Test Smell Yoğunluğu (Assertion Roulette, Sleepy Test, Conditional Logic, Eager Test), **Over-Mocking Oranı** | AST smell detektörleri (PyNose / ESLint test kuralları / Tree-sitter smell kuralları) |
| **6** | **Altyapı & İzolasyon** | DB İzolasyon Tipi (Gerçek/Testcontainers vs Mock/Rollback), Yakalanan Dış Ağ Sızıntı Sayısı, Paralelleşme Çarpanı | Egress proxy logu + container kaynak telemetrisi |

---

## 4. Ayrı Bug & Spec İhlali Vitrini (Bug Showcase)

Spec-First bir sistemde **yeni yazılan bir testin kırmızı yanması her zaman kötü değildir** — aksine, spec'e aykırı çalışan gerçek bir uygulama bug'ını yakalamış olabilir!

Bu nedenle B kolunda kırmızı yanan her test deterministik + kanıtlı bir sınıflandırmadan geçer:

| Sınıf | Anlamı | Gösterim Yeri |
|---|---|---|
| **`CONFIRMED_APP_BUG` (Spec İhlali)** | Test geçerli, deterministik (N koşuda da aynı hatayı veriyor), teknik kontrata uyuyor ve ilgili Spec maddesiyle (`BR-*` / `UC-*`) doğrudan çelişen uygulama davranışını yakalıyor. | **Ayrı "Bug & Spec İhlali Vitrini"** (Benchmark'ı "B kolu kırık" diye kirletmez; kazanım olarak öne çıkarılır!) |
| **`INFRA_BLOCKED` (Altyapı / Ortam Engeli)** | Zaman aşımı, container/emülatör hatası veya engellenen dış ağ isteği. | **Bekletilen / Engelli Testler** listesi (`BEKLET`) |
| **`FLAKY_CANDIDATE` (Kararsız)** | Tekrarlı koşularda bazen geçip bazen kalıyor. | **Kararlılık & Flaky Raporu** |
| **`INVALID_GENERATED_TEST` (Hatalı Üretim)** | Derlenmeyen, yanlış imza kullanan veya spec'le çelişen üretilmiş test. | B kolundan elenir; ilgili test üreticisine düzeltme için geri gönderilir. |

### Bug Vitrini Kayıt Şeması (Her Bulgu İçin Zorunlu Kanıt)
- **Bug ID & Önem Düzeyi** (Kritik / Yüksek / Orta)
- **İhlal Edilen Spec Maddesi** (`BR-14`: kaynak dosya + satır veya kullanıcı onay kaydı)
- **Etkilenen Servisler / Çapraz Sınır** (örn. `billing-api` → `auth-api`)
- **Beklenen Davranış (Spec) vs Gerçekleşen Davranış (Uygulama)**
- **Tekrar Üretim Kanıtı:** B-kolu test dosyası, çalıştırılan komut, çıkış kodu, hata/stack trace, varsa Playwright/Maestro ekran görüntüsü veya trace kaydı.
