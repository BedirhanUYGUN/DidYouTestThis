let currentState = null;
let activeLayer = 'all';

const ROLE_META = [
  { id: 'lead', title: 'LEAD — Kullanıcı Asistanı & Orkestratör', isLead: true, defaultBrief: '' },
  { id: 'spec-analyst', title: 'Spec & Domain Analisti', isLead: false, defaultBrief: 'Bağlı repolardaki spec/dokümanları inceleyip iş kuralları (BR/FR/UC) listesini çıkar.' },
  { id: 'graph-analyst', title: 'Sınır & İlişki Analisti (Graph)', isLead: false, defaultBrief: '4 katmanlı grafiği ve çapraz sınır boşluklarını analiz edip riskleri raporla.' },
  { id: 'suite-auditor', title: 'Mevcut Test Denetçisi', isLead: false, defaultBrief: 'Mevcut test dosyalarının sağlığını, smell/over-mocking ve CI/DB eksiklerini denetle.' },
  { id: 'gen-unit', title: 'Test Üretici — Birim & İş Kuralı', isLead: false, defaultBrief: 'Çıkarılan spec kuralları için eksik birim/iş kuralı test senaryolarını hazırla.' },
  { id: 'gen-integration', title: 'Test Üretici — Entegrasyon & DB Sınırı', isLead: false, defaultBrief: 'Servisler arası paylaşılan DB/event/API sınırları için entegrasyon testleri tasarla.' },
  { id: 'gen-e2e', title: 'Test Üretici — E2E (Web / Mobil)', isLead: false, defaultBrief: 'Kritik kullanıcı akışları için E2E test senaryolarını hazırla.' },
  { id: 'test-optimizer', title: 'Test Optimizasyoncusu', isLead: false, defaultBrief: 'Mevcut testleri hızlandırma, flaky giderme ve DB/CI optimizasyon önerileri çıkar.' },
];

const PLAIN_GATES = [
  {
    id: 'GATE-3',
    title: 'Doküman / Spec Doğruluk Kaynağı Onayı',
    desc: 'Sistem iş kurallarını koddan değil, bulduğu spec ve karar dokümanlarından okuyacak. Mevcut dokümanlarla devam edilsin mi?',
  },
  {
    id: 'GATE-1',
    title: 'İzole Çalıştırma Ortamı İzni',
    desc: 'Mevcut bilgisayarına ve kurulu paketlerine dokunmadan ayrı bir izole sandbox/container ortamı kurulsun mu?',
  },
  {
    id: 'GATE-2',
    title: 'Dış Ağ / Canlı Servis Koruması',
    desc: 'Testler sırasında dış URL veya canlı servislere giden istekler otomatik engellensin ve sana sorulsun mu?',
  },
  {
    id: 'GATE-4',
    title: 'İzole B-Koluna Test Yazma & Optimizasyon',
    desc: 'Orijinal repona dokunmadan ayrı B-kolu kopyasına eksik testler yazılabilir ve mevcut testler hızlandırılabilir mi?',
  },
  {
    id: 'GATE-5',
    title: 'Maliyet / Süre Sigortası (Opsiyonel)',
    desc: 'Uzun süren analiz veya tartışmalarda sistem durup senden devam onayı istesin mi?',
  },
];

const PROVIDER_LABELS = {
  'opencode-go': 'OpenCode Go',
  'codex-cli': 'OpenAI Codex',
  'claude-cli': 'Claude Code',
  'direct-api': 'Özel Model / API',
  'opencode-run': 'OpenCode',
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 5500);
}

function switchTab(tabName) {
  document.querySelectorAll('.step-tab').forEach((b) => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.panel').forEach((p) => {
    const show = p.id === `panel-${tabName}`;
    p.classList.toggle('active', show);
    p.hidden = !show;
  });
}

async function fetchState() {
  const res = await fetch('/api/state');
  currentState = await res.json();
  renderAll();
}

function renderOracleStamp(state) {
  const stamp = state.oracle_stamp;
  const specCount = stamp?.spec_sources?.length ?? 0;
  const ruleCount = state.graph?.summary?.spec_rules ?? 0;
  const approved = Boolean(stamp?.approved_at);

  document.getElementById('oracle-stamp-bar').innerHTML = `
    <div>
      <strong>Doğruluk Kaynağı: Yalnızca Spec &amp; Karar Dokümanları</strong>
      <span> — Kod kendi doğrusunun ölçütü yapılmaz (koda sadece teknik imza/endpoint/şema için bakılır).</span>
    </div>
    <div class="oracle-meta">
      <span><strong>${specCount}</strong> spec dosyası</span>
      <span>·</span>
      <span><strong>${ruleCount}</strong> kural</span>
      <span>·</span>
      ${approved ? '<span class="badge badge-ok">Onaylandı</span>' : '<span class="badge badge-warn">2. Adımda Onay Bekliyor</span>'}
    </div>
  `;
}

function renderOverview(state) {
  const repos = state.discovery?.repos ?? [];
  const specFiles = state.discovery?.drift?.spec_files_scanned ?? [];
  const specRules = state.graph?.summary?.spec_rules ?? 0;
  const gaps = state.graph?.cross_boundary_gaps ?? [];
  const leaks = state.discovery?.preflight?.potential_unisolated_leaks ?? [];
  const drift = state.discovery?.drift;
  const bugs = state.verified_bugs ?? [];

  const approvalByGate = new Map((state.approvals ?? []).map((a) => [a.gate_id, a]));
  const pendingCount = PLAIN_GATES.filter((g) => !approvalByGate.has(g.id)).length;
  document.getElementById('pending-gates-pill').textContent = String(pendingCount);
  document.getElementById('bugs-count-pill').textContent = String(bugs.length);

  const banner = document.getElementById('next-action-banner');
  if (!repos.length) {
    banner.innerHTML = `
      <div>
        <h3>1. Adım: Proje yolu gir veya üst kutudan LEAD'e doğrudan yaz</h3>
        <p>Üst kutuya hem klasör yolu (<code>C:\\...</code>) hem de doğal dil talimatı (<em>"docs/ içine bakar mısın?"</em>) yazabilirsin.</p>
      </div>
    `;
  } else if (!approvalByGate.has('GATE-3')) {
    banner.innerHTML = `
      <div>
        <h3>Tarama tamamlandı: ${specFiles.length} spec dosyası ve ${specRules} kural bulundu</h3>
        <p>Sıradaki adım: <strong>2. Adım (Onayların)</strong> sekmesine geçip onayları ver, ardından 3. adımda LEAD ve alt ajanları çalıştır.</p>
      </div>
      <button type="button" class="btn btn-primary" id="goto-step2-btn">2. Adıma Geç: Onaylar →</button>
    `;
  } else {
    banner.innerHTML = `
      <div>
        <h3>Hazır! Onaylar tamam — LEAD ve alt ajanları farklı modellerle çalıştırabilirsin</h3>
        <p><strong>3. Adım (Ekip &amp; Modeller)</strong> sekmesinde LEAD'e görev ver; LEAD kendi başına alt ajanları çağırabilir veya sen kartlardan tek tıkla çağırabilirsin.</p>
      </div>
      <button type="button" class="btn btn-primary" id="goto-step3-btn">3. Adıma Geç: Ekip &amp; LEAD →</button>
    `;
  }

  document.getElementById('kpi-grid').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Bulunan Spec &amp; Kural</div>
      <div class="kpi-value" style="color:${specFiles.length ? 'var(--ok)' : 'var(--danger)'}">${specFiles.length} / ${specRules}</div>
      <div class="kpi-sub">${specFiles.length} dosya · ${specRules} FR/BR/GATE kuralı</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Doküman–Kod Uyumu</div>
      <div class="kpi-value" style="color:${(drift?.drift_ratio_pct ?? 0) > 0 ? 'var(--warn)' : 'var(--ok)'}">%${Math.max(0, 100 - (drift?.drift_ratio_pct ?? 0)).toFixed(1)}</div>
      <div class="kpi-sub">${drift?.broken_references?.length ?? 0} uyuşmayan referans</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Dış Ağ / Güvenlik Riski</div>
      <div class="kpi-value" style="color:${leaks.length ? 'var(--warn)' : 'var(--ok)'}">${leaks.length}</div>
      <div class="kpi-sub">${leaks.length ? 'İzole ortamda engellenecek' : 'Dış sızıntı görünmüyor'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Çapraz Sınır Boşluğu</div>
      <div class="kpi-value" style="color:${gaps.length ? 'var(--danger)' : 'var(--ok)'}">${gaps.length}</div>
      <div class="kpi-sub">Servisler arası testsiz bağlantı</div>
    </div>
  `;

  const badgeEl = document.getElementById('drift-status-badge');
  const specsBox = document.getElementById('specs-found-box');
  if (!drift) {
    badgeEl.className = 'badge badge-info';
    badgeEl.textContent = 'Bekliyor';
    specsBox.innerHTML = '<p class="muted">Henüz proje taranmadı.</p>';
  } else {
    badgeEl.className =
      drift.spec_status === 'HEALTHY'
        ? 'badge badge-ok'
        : drift.spec_status === 'MISSING_SPECS' || drift.spec_status === 'HIGH_DRIFT'
        ? 'badge badge-danger'
        : 'badge badge-warn';
    badgeEl.textContent =
      drift.spec_status === 'MISSING_SPECS'
        ? 'Spec Bulunamadı'
        : drift.spec_status === 'HEALTHY'
        ? 'Güncel'
        : `%${drift.drift_ratio_pct} Fark Var`;

    const chips = specFiles.length
      ? `<div class="spec-chip-list">${specFiles.map((f) => `<span class="spec-chip">${esc(f)}</span>`).join('')}</div>`
      : '<p class="muted">Hiç spec/doküman bulunamadı — üst kutudan LEAD\'e klasör yolunu yazabilirsin.</p>';

    const brokenHtml = drift.broken_references.length
      ? `<div class="muted"><strong>Kodda karşılığı bulunamayan doküman referansları (${drift.broken_references.length}):</strong></div>
         <div class="stack">${drift.broken_references
           .slice(0, 6)
           .map((b) => `<div class="item-row"><span class="mono">${esc(b.doc_file)}:${b.line}</span><strong class="mono">${esc(b.reference)}</strong></div>`)
           .join('')}</div>`
      : '<p class="muted">Dokümandaki tüm teknik referanslar kodla uyumlu.</p>';

    specsBox.innerHTML = `${chips}${brokenHtml}`;
  }

  const pf = state.discovery?.preflight;
  const pfBadge = document.getElementById('preflight-badge');
  const pfBox = document.getElementById('preflight-box');
  if (!pf) {
    pfBox.innerHTML = '<p class="muted">Tarama sonrası güvenlik özeti burada görünür.</p>';
  } else {
    const hasRisk = pf.requires_gate2_confirmation;
    pfBadge.className = hasRisk ? 'badge badge-warn' : 'badge badge-ok';
    pfBadge.textContent = hasRisk ? 'Dikkat Gerektiriyor' : 'Temiz';
    pfBox.innerHTML = `
      <div class="item-row"><span>Dışa Çıkan Sızıntı Adayı</span><strong class="mono">${pf.potential_unisolated_leaks.length}</strong></div>
      <div class="item-row"><span>Canlı URL Uyarısı (.env)</span><strong class="mono">${pf.layer1_live_url_warnings.length}</strong></div>
      <div class="item-row"><span>Mevcut Test İzolasyon Araçları</span><span class="mono">${esc(pf.layer2_test_isolation_tools.join(', ') || 'Yok')}</span></div>
    `;
  }

  const wrap = document.getElementById('repos-table-wrap');
  wrap.innerHTML = !repos.length
    ? '<p class="muted">Henüz proje taranmadı.</p>'
    : `
      <table>
        <thead><tr><th>Proje</th><th>Diller</th><th>Framework</th><th>Test Aracı</th><th>Spec Dosyası</th><th>Kaynak / Test</th></tr></thead>
        <tbody>
          ${repos
            .map(
              (r) => `
            <tr>
              <td class="mono"><strong>${esc(r.name)}</strong></td>
              <td class="mono">${esc(r.languages.join(', ') || '-')}</td>
              <td class="mono">${esc(r.frameworks.join(', ') || '-')}</td>
              <td class="mono">${esc(r.test_runners.join(', ') || '-')}</td>
              <td class="mono">${r.spec_files.length}</td>
              <td class="mono">${r.source_files.length} / ${r.test_files.length}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
}

function renderGates(state) {
  const approvalByGate = new Map((state.approvals ?? []).map((a) => [a.gate_id, a]));
  document.getElementById('gates-list').innerHTML = PLAIN_GATES.map((g) => {
    const rec = approvalByGate.get(g.id);
    const badge = rec
      ? rec.decision === 'approved'
        ? '<span class="badge badge-ok">Onaylandı</span>'
        : '<span class="badge badge-danger">Reddedildi</span>'
      : '<span class="badge badge-warn">Bekliyor</span>';
    return `
      <div class="gate-row">
        <div>
          <div><strong>${esc(g.title)}</strong> ${badge} <span class="muted mono">(${g.id})</span></div>
          <div class="muted">${esc(g.desc)}</div>
        </div>
        <div class="gate-actions">
          <button type="button" class="btn btn-sm btn-ok" data-gate="${g.id}" data-decision="approved">Onayla</button>
          <button type="button" class="btn btn-sm btn-danger" data-gate="${g.id}" data-decision="rejected">Reddet</button>
        </div>
      </div>
    `;
  }).join('');
}

function buildModelOptionsHtml(catalog, selectedModel) {
  const go = catalog?.opencode_go ?? ['opencode-go/deepseek-v4.1-flash-fast'];
  const free = catalog?.opencode_free ?? [];
  const oai = catalog?.openai_oauth ?? [];

  const opt = (m) => `<option value="${esc(m)}" ${m === selectedModel ? 'selected' : ''}>${esc(m)}</option>`;
  const groups = [];
  if (go.length) groups.push(`<optgroup label="OpenCode Go (${go.length})">${go.map(opt).join('')}</optgroup>`);
  if (free.length) groups.push(`<optgroup label="OpenCode Ücretsiz (${free.length})">${free.map(opt).join('')}</optgroup>`);
  if (oai.length) groups.push(`<optgroup label="OpenCode OpenAI OAuth (${oai.length})">${oai.map(opt).join('')}</optgroup>`);
  if (selectedModel && !go.includes(selectedModel) && !free.includes(selectedModel) && !oai.includes(selectedModel)) {
    groups.unshift(`<optgroup label="Seçili / Özel Model">${opt(selectedModel)}</optgroup>`);
  }
  return groups.join('');
}

function renderTeam(state) {
  const bindings = state.provider_bindings ?? [];
  const byRole = new Map(bindings.map((b) => [b.role_id, b]));
  const catalog = state.model_catalog ?? { opencode_go: state.opencode_go_models ?? [], opencode_free: [], openai_oauth: [], all: [] };
  const totalModels = (catalog.all ?? []).length || (catalog.opencode_go ?? []).length;

  document.getElementById('model-count-label').textContent =
    `${totalModels} canlı model yüklü (${catalog.fetched_live ? 'canlı OpenCode listesi' : 'varsayılan liste'}) · Her rol bağımsız seçilebilir`;

  const leadBind = byRole.get('lead');
  if (leadBind) {
    document.getElementById('lead-active-model').textContent =
      `${PROVIDER_LABELS[leadBind.provider] ?? leadBind.provider} · ${leadBind.model.replace('opencode-go/', '')}`;
  }

  // Room messages
  const feed = document.getElementById('room-messages');
  const msgs = state.messages ?? [];
  feed.innerHTML = !msgs.length
    ? '<p class="muted">Oda henüz sessiz. Üst kutudan veya alttan LEAD asistanına yazabilirsin.</p>'
    : msgs
        .map(
          (m) => `
      <div class="msg-card">
        <div class="msg-meta">
          <strong class="mono">${esc(m.sender_role)}</strong>
          <span class="muted">→</span>
          <span class="mono">${esc(m.target_role)}</span>
          <span class="badge ${m.mode === 'decision' ? 'badge-ok' : m.mode === 'answer' ? 'badge-info' : m.mode === 'handoff' ? 'badge-ok' : 'badge-warn'}">${esc(m.mode)}</span>
        </div>
        <div>${esc(m.body)}</div>
      </div>`
        )
        .join('');
  feed.scrollTop = feed.scrollHeight;

  // Individual inline provider + model cards for LEAD and EVERY sub-agent
  const container = document.getElementById('role-cards-container');
  const renderCard = (meta) => {
    const b = byRole.get(meta.id) ?? { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash-fast' };
    const isCustomInput = b.provider !== 'opencode-go';
    const providerOptions = [
      ['opencode-go', 'OpenCode Go'],
      ['codex-cli', 'OpenAI Codex'],
      ['claude-cli', 'Claude Code'],
      ['direct-api', 'Özel Model ID'],
    ]
      .map(([val, lbl]) => `<option value="${val}" ${b.provider === val ? 'selected' : ''}>${lbl}</option>`)
      .join('');

    return `
      <div class="role-card ${meta.isLead ? 'is-lead' : ''}" data-role-card="${meta.id}">
        <div class="role-card-head">
          <strong>${esc(meta.title)}</strong>
          <span class="badge badge-info">${esc(PROVIDER_LABELS[b.provider] ?? b.provider)} · ${esc(b.model.replace('opencode-go/', ''))}</span>
        </div>
        <div class="role-controls">
          <select class="role-provider-select" data-role="${meta.id}" aria-label="${esc(meta.title)} sağlayıcı">
            ${providerOptions}
          </select>
          <select class="role-model-select ${isCustomInput ? 'hidden' : ''}" data-role="${meta.id}" aria-label="${esc(meta.title)} model">
            ${buildModelOptionsHtml(catalog, b.model)}
          </select>
          <input class="role-model-input ${isCustomInput ? '' : 'hidden'}" data-role="${meta.id}" type="text" value="${esc(b.model)}" placeholder="Örn. opencode-go/deepseek-v5 veya codex-default" aria-label="${esc(meta.title)} özel model" />
          <div class="role-btn-group">
            <button type="button" class="btn btn-sm btn-primary role-save-btn" data-role="${meta.id}">Kaydet</button>
            ${meta.isLead ? '' : `<button type="button" class="btn btn-sm btn-ok role-dispatch-btn" data-role="${meta.id}">Çağır</button>`}
          </div>
        </div>
      </div>
    `;
  };

  const leadMeta = ROLE_META.filter((r) => r.isLead);
  const subMeta = ROLE_META.filter((r) => !r.isLead);
  container.innerHTML = `
    <div class="role-section-label">Orkestratör (LEAD)</div>
    ${leadMeta.map(renderCard).join('')}
    <div class="role-section-label">Alt Ajanlar (Her biri farklı modelle çalışabilir ve çağrılabilir)</div>
    ${subMeta.map(renderCard).join('')}
  `;
}

function renderResults(state) {
  const gaps = state.graph?.cross_boundary_gaps ?? [];
  document.getElementById('gaps-table-wrap').innerHTML = !gaps.length
    ? '<p class="muted">Çapraz sınır boşluğu tespit edilmedi. Birden fazla servis reposu bağladığında ortak DB/event/API boşlukları burada listelenir.</p>'
    : `
      <table>
        <thead><tr><th>Önem</th><th>Ortak Sınır</th><th>Yazan Servis</th><th>Okuyan Servis</th><th>Açıklama</th></tr></thead>
        <tbody>
          ${gaps
            .map(
              (g) => `
            <tr>
              <td><span class="badge ${g.severity === 'critical' ? 'badge-danger' : 'badge-warn'}">${esc(g.severity.toUpperCase())}</span></td>
              <td class="mono"><strong>${esc(g.boundary_node)}</strong></td>
              <td class="mono">${esc(g.writer_service)}<br/><span class="muted">${esc(g.writer_evidence)}</span></td>
              <td class="mono">${esc(g.reader_service)}<br/><span class="muted">${esc(g.reader_evidence)}</span></td>
              <td>${esc(g.explanation)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;

  const card = state.benchmark;
  document.getElementById('benchmark-wrap').innerHTML = !card
    ? '<p class="muted">Henüz A/B Benchmark koşulmadı. Eski test seti ile yeni/optimize test seti kıyaslandığında 6 boyutlu karne burada görünecek.</p>'
    : `
      <div class="table-wrap">
        <table>
          <thead><tr><th>Boyut</th><th>Eski Testler (A)</th><th>Yeni/Optimize (B)</th><th>Fark</th></tr></thead>
          <tbody>
            <tr><td>Mutation Score</td><td class="mono">%${card.arm_a.mutation.mutation_score_pct}</td><td class="mono">%${card.arm_b.mutation.mutation_score_pct}</td><td class="mono"><strong>${card.deltas.mutation_score_delta_pct >= 0 ? '+' : ''}%${card.deltas.mutation_score_delta_pct}</strong></td></tr>
            <tr><td>Spec Kapsamı</td><td class="mono">%${card.arm_a.spec_coverage_pct}</td><td class="mono">%${card.arm_b.spec_coverage_pct}</td><td class="mono"><strong>${card.deltas.spec_coverage_delta_pct >= 0 ? '+' : ''}%${card.deltas.spec_coverage_delta_pct}</strong></td></tr>
            <tr><td>Medyan Süre</td><td class="mono">${card.arm_a.median_duration_ms} ms</td><td class="mono">${card.arm_b.median_duration_ms} ms</td><td class="mono">${card.deltas.duration_delta_ms >= 0 ? '+' : ''}${card.deltas.duration_delta_ms} ms</td></tr>
            <tr><td>Test Smell Sayısı</td><td class="mono">${card.arm_a.health.total_smells}</td><td class="mono">${card.arm_b.health.total_smells}</td><td class="mono">${card.deltas.smells_delta >= 0 ? '+' : ''}${card.deltas.smells_delta}</td></tr>
          </tbody>
        </table>
      </div>
    `;

  const bugs = state.verified_bugs ?? [];
  document.getElementById('bugs-showcase').innerHTML = !bugs.length
    ? '<p class="muted">Henüz yakalanmış uygulama bug\'ı / spec ihlali yok.</p>'
    : bugs
        .map(
          (b) => `
      <div class="bug-card">
        <div class="msg-meta">
          <span class="badge badge-danger">${esc(b.severity.toUpperCase())}</span>
          <strong class="mono">${esc(b.bug_id)}</strong>
          <span class="badge badge-info">${esc(b.spec_ref)}</span>
        </div>
        <div><strong>Beklenen (Spec):</strong> ${esc(b.expected_behavior)}</div>
        <div><strong>Gerçekleşen:</strong> <span class="mono">${esc(b.actual_behavior)}</span></div>
        <pre class="code-block">${esc(b.evidence_excerpt)}</pre>
      </div>`
        )
        .join('');
}

function renderTechDrawer(state) {
  const graph = state.graph;
  const svgWrap = document.getElementById('graph-svg-wrap');
  if (!graph) {
    svgWrap.innerHTML = '<p class="muted">Grafik için önce proje taraması yapın.</p>';
  } else {
    const nodes = (graph.nodes ?? []).filter((n) => activeLayer === 'all' || n.layer === activeLayer);
    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges = (graph.edges ?? []).filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    const layers = ['spec', 'contract', 'data', 'code'];
    const layerColors = { spec: '#a855f7', contract: '#38bdf8', data: '#f59e0b', code: '#22c55e' };
    const positions = new Map();
    const colWidth = 265;
    let maxRows = 1;

    layers.forEach((l, c) => {
      const colNodes = nodes.filter((n) => n.layer === l).slice(0, 14);
      maxRows = Math.max(maxRows, colNodes.length);
      colNodes.forEach((n, idx) => positions.set(n.id, { x: 16 + c * colWidth, y: 42 + idx * 40, node: n }));
    });

    const width = Math.max(1060, layers.length * colWidth + 30);
    const height = Math.max(240, maxRows * 40 + 60);
    const headersSvg = layers
      .map((l, i) => `<text x="${16 + i * colWidth}" y="22" fill="${layerColors[l]}" font-size="12" font-weight="700" font-family="ui-monospace,monospace">${l.toUpperCase()}</text>`)
      .join('');
    const edgeSvg = edges
      .map((e) => {
        const a = positions.get(e.from);
        const b = positions.get(e.to);
        if (!a || !b) return '';
        return `<line x1="${a.x + 110}" y1="${a.y + 13}" x2="${b.x + 110}" y2="${b.y + 13}" stroke="#475569" stroke-opacity="0.5" stroke-width="1.3" />`;
      })
      .join('');
    const nodeSvg = [...positions.values()]
      .map(({ x, y, node }) => {
        const color = layerColors[node.layer] ?? '#94a3b8';
        const label = node.label.length > 27 ? `${node.label.slice(0, 26)}…` : node.label;
        return `<g><rect x="${x}" y="${y}" width="225" height="26" rx="6" fill="var(--surface)" stroke="${color}" stroke-width="1.3"/><text x="${x + 8}" y="${y + 17}" fill="var(--ink)" font-size="11" font-family="ui-monospace,monospace">${esc(label)}</text></g>`;
      })
      .join('');
    svgWrap.innerHTML = `<svg width="${width}" height="${height}" role="img" aria-label="4 Katmanlı Sistem Grafiği">${headersSvg}${edgeSvg}${nodeSvg}</svg>`;
  }

  document.getElementById('providers-list').innerHTML = (state.providers_installed ?? [])
    .map(
      (p) => `
    <div class="item-row">
      <strong class="mono">${esc(p.name)}</strong>
      <span class="badge ${p.installed ? 'badge-ok' : 'badge-warn'}">${p.installed ? esc(p.version ?? 'Kurulu') : 'Kurulu Değil'}</span>
    </div>`
    )
    .join('');

  document.getElementById('events-list').innerHTML = [...(state.events ?? [])]
    .reverse()
    .slice(0, 25)
    .map((e) => `<div class="item-row"><strong class="mono">#${e.id} ${esc(e.event_type)}</strong><span class="muted mono">${esc(e.actor_role)}</span></div>`)
    .join('');
}

function renderAll() {
  if (!currentState) return;
  renderOracleStamp(currentState);
  renderOverview(currentState);
  renderGates(currentState);
  renderTeam(currentState);
  renderResults(currentState);
  renderTechDrawer(currentState);
}

// Navigation
document.querySelectorAll('.step-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.getElementById('next-action-banner').addEventListener('click', (ev) => {
  if (ev.target.id === 'goto-step2-btn') switchTab('gates');
  if (ev.target.id === 'goto-step3-btn') switchTab('team');
});
document.getElementById('tech-drawer-toggle').addEventListener('click', () => {
  const drawer = document.getElementById('tech-drawer');
  drawer.classList.toggle('hidden');
  if (!drawer.classList.contains('hidden')) drawer.scrollIntoView({ behavior: 'smooth' });
});
document.getElementById('theme-toggle').addEventListener('click', () => {
  document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
});
document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    activeLayer = chip.dataset.layer;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    if (currentState) renderTechDrawer(currentState);
  });
});

// Universal Top-Bar Command Form (accepts natural language for LEAD OR repo directory paths!)
document.getElementById('command-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const inputEl = document.getElementById('command-input');
  const btn = document.getElementById('command-submit-btn');
  const text = inputEl.value.trim();
  if (!text) return;

  const invokeLead = document.getElementById('invoke-lead-checkbox').checked;
  btn.disabled = true;
  btn.textContent = 'İşleniyor...';
  try {
    const res = await fetch('/api/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: text, invoke_lead: invokeLead }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'İşlem başarısız');

    inputEl.value = '';
    if (data.navigate_to) switchTab(data.navigate_to);

    if (data.kind === 'direct_repo_paths') {
      showToast(`Tarama tamamlandı: ${data.discovery.repos.length} repo, ${data.graph.summary.spec_rules} kural bulundu.`);
    } else if (data.lead_reply) {
      showToast(
        data.lead_reply.ok
          ? `LEAD (${data.lead_reply.model.replace('opencode-go/', '')}) yanıtladı (${(data.lead_reply.duration_ms / 1000).toFixed(1)} sn).`
          : `Mesaj odaya düştü; LEAD yanıt hatası: ${data.lead_reply.error ?? 'hata'}`
      );
    } else {
      showToast('Mesajın LEAD sohbetine iletildi.');
    }
    await fetchState();
  } catch (err) {
    showToast(`Hata: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "LEAD'e İlet / Tara";
  }
});

// Gate decisions
document.getElementById('gates-list').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-gate]');
  if (!btn) return;
  const gateId = btn.dataset.gate;
  const decision = btn.dataset.decision;
  const res = await fetch(`/api/gates/${encodeURIComponent(gateId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision,
      selected_option: decision === 'approved' ? 'user_confirmed_in_ui' : 'user_rejected_in_ui',
      summary: `${gateId} kullanıcı tarafından ${decision} olarak işaretlendi.`,
    }),
  });
  if (res.ok) {
    showToast(`${gateId} kararı kaydedildi.`);
    await fetchState();
  }
});

// LEAD live chat form
document.getElementById('lead-message-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = document.getElementById('lead-msg-input');
  const sendBtn = document.getElementById('lead-send-btn');
  const invokeLead = document.getElementById('invoke-lead-checkbox').checked;
  const body = input.value.trim();
  if (!body) return;
  sendBtn.disabled = true;
  sendBtn.textContent = invokeLead ? 'LEAD Çalışıyor...' : 'Gönderiliyor...';
  try {
    const res = await fetch('/api/room/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body, invoke_lead: invokeLead }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Mesaj gönderilemedi');
    input.value = '';
    if (invokeLead && data.lead_reply) {
      showToast(
        data.lead_reply.ok
          ? `LEAD (${data.lead_reply.model.replace('opencode-go/', '')}) ${(data.lead_reply.duration_ms / 1000).toFixed(1)} sn içinde yanıtladı.`
          : `LEAD hatası: ${data.lead_reply.error ?? 'bilinmeyen hata'}`
      );
    } else {
      showToast('Mesaj odaya kaydedildi.');
    }
    await fetchState();
  } catch (err) {
    showToast(`Hata: ${err.message}`);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = 'Gönder';
  }
});

// Refresh live models from OpenCode CLI
document.getElementById('refresh-models-btn').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Yenileniyor...';
  try {
    const res = await fetch('/api/providers/refresh', { method: 'POST' });
    const data = await res.json();
    if (res.ok) {
      showToast(`Model listesi yenilendi: ${data.model_catalog.all.length} model algılandı.`);
      await fetchState();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Modelleri Yenile';
  }
});

// Per-role inline provider toggle, Hot-Swap save, and 1-click sub-agent Dispatch
document.getElementById('role-cards-container').addEventListener('change', (ev) => {
  const provSel = ev.target.closest('.role-provider-select');
  if (!provSel) return;
  const card = provSel.closest('.role-card');
  const modelSel = card.querySelector('.role-model-select');
  const modelInp = card.querySelector('.role-model-input');
  const isOpenCode = provSel.value === 'opencode-go';
  modelSel.classList.toggle('hidden', !isOpenCode);
  modelInp.classList.toggle('hidden', isOpenCode);
  if (!isOpenCode) {
    if (provSel.value === 'codex-cli') modelInp.value = 'codex-default';
    else if (provSel.value === 'claude-cli') modelInp.value = 'claude-default';
    else modelInp.value = 'opencode-go/deepseek-v4-pro';
  }
});

document.getElementById('role-cards-container').addEventListener('click', async (ev) => {
  const saveBtn = ev.target.closest('.role-save-btn');
  if (saveBtn) {
    const roleId = saveBtn.dataset.role;
    const card = saveBtn.closest('.role-card');
    const provider = card.querySelector('.role-provider-select').value;
    const model =
      provider === 'opencode-go'
        ? card.querySelector('.role-model-select').value
        : card.querySelector('.role-model-input').value.trim() || 'default';

    saveBtn.disabled = true;
    try {
      const res = await fetch('/api/hot-swap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role_id: roleId, provider, model }),
      });
      const data = await res.json();
      if (res.ok) {
        const box = document.getElementById('capsule-preview');
        box.textContent = data.capsule_prompt;
        box.classList.remove('hidden');
        showToast(`Hot-Swap: ${roleId} → ${PROVIDER_LABELS[provider] ?? provider} (${model.replace('opencode-go/', '')})`);
        await fetchState();
      }
    } finally {
      saveBtn.disabled = false;
    }
    return;
  }

  const dispatchBtn = ev.target.closest('.role-dispatch-btn');
  if (dispatchBtn) {
    const roleId = dispatchBtn.dataset.role;
    const meta = ROLE_META.find((r) => r.id === roleId);
    const brief = window.prompt(`${meta?.title ?? roleId} ajanına verilecek görev:`, meta?.defaultBrief ?? '');
    if (!brief || !brief.trim()) return;

    dispatchBtn.disabled = true;
    dispatchBtn.textContent = 'Çalışıyor...';
    try {
      const res = await fetch('/api/orchestrator/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_role: roleId, brief: brief.trim() }),
      });
      const data = await res.json();
      if (res.ok) {
        showToast(
          data.ok
            ? `${roleId} (${data.model.replace('opencode-go/', '')}) görevini ${(data.duration_ms / 1000).toFixed(1)} sn içinde tamamlayıp odaya yazdı.`
            : `${roleId} hatası: ${data.error ?? 'bilinmeyen hata'}`
        );
        await fetchState();
      }
    } finally {
      dispatchBtn.disabled = false;
      dispatchBtn.textContent = 'Çağır';
    }
  }
});

// Live SSE
const sseBadge = document.getElementById('sse-badge');
const evtSource = new EventSource('/api/events/stream');
evtSource.addEventListener('update', () => fetchState());
evtSource.onerror = () => {
  sseBadge.className = 'status-pill status-warn';
  sseBadge.innerHTML = '<span class="dot" aria-hidden="true"></span> Yeniden Bağlanıyor';
};
evtSource.onopen = () => {
  sseBadge.className = 'status-pill status-ok';
  sseBadge.innerHTML = '<span class="dot" aria-hidden="true"></span> Canlı';
};

fetchState();
