let currentState = null;
let activeLayer = 'all';

const GATE_DESCRIPTIONS = {
  'GATE-1': 'İzole Ortam / Sandbox Kurulum Onayı (Docker vs Mevcut Makine)',
  'GATE-2': 'Dış Ağ / Canlı URL / Egress Erişim Onayı',
  'GATE-3': 'Spec-First Oracle & Doc–Code Drift Devam Onayı',
  'GATE-4': 'B-Kolu Test Üretimi ve Optimizasyon Planı Onayı',
  'GATE-5': 'İsteğe Bağlı Token / Süre Bütçe Sigortası',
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
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 4500);
}

async function fetchState() {
  const res = await fetch('/api/state');
  currentState = await res.json();
  renderAll();
}

function renderOracleStamp(stamp) {
  const bar = document.getElementById('oracle-stamp-bar');
  const sources = stamp?.spec_sources?.length ? stamp.spec_sources.join(', ') : 'Henüz spec taranmadı';
  bar.innerHTML = `
    <div>
      <strong>ORACLE MODU: ${esc(stamp?.oracle_mode ?? 'SPEC_ONLY')}</strong>
      <span> — ${esc(stamp?.warning ?? '')}</span>
    </div>
    <div class="oracle-meta">
      Kaynaklar: ${esc(sources)} · Drift: ${esc(stamp?.drift_summary ?? '-')} · Onay: ${esc(stamp?.approved_at ?? 'GATE-3 Bekliyor')}
    </div>
  `;
}

function renderOverview(state) {
  const repos = state.discovery?.repos ?? [];
  const gaps = state.graph?.cross_boundary_gaps ?? [];
  const leaks = state.discovery?.preflight?.potential_unisolated_leaks ?? [];
  const driftPct = state.discovery?.drift?.drift_ratio_pct ?? 0;
  const bugs = state.verified_bugs ?? [];

  document.getElementById('bugs-count-pill').textContent = String(bugs.length);

  document.getElementById('kpi-grid').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Bağlı Repo</div><div class="kpi-value">${repos.length}</div></div>
    <div class="kpi-card"><div class="kpi-label">Çapraz Sınır Boşluğu</div><div class="kpi-value" style="color:${gaps.length ? 'var(--danger)' : 'var(--ok)'}">${gaps.length}</div></div>
    <div class="kpi-card"><div class="kpi-label">Doc–Code Drift</div><div class="kpi-value" style="color:${driftPct > 0 ? 'var(--warn)' : 'var(--ok)'}">%${driftPct}</div></div>
    <div class="kpi-card"><div class="kpi-label">Pre-Flight Sızıntı Riski</div><div class="kpi-value" style="color:${leaks.length ? 'var(--warn)' : 'var(--ok)'}">${leaks.length}</div></div>
    <div class="kpi-card"><div class="kpi-label">Doğrulanmış Bug Vitrini</div><div class="kpi-value" style="color:${bugs.length ? 'var(--danger)' : 'var(--ok)'}">${bugs.length}</div></div>
  `;

  // Hard Approval Gates
  const approvalByGate = new Map();
  for (const a of state.approvals ?? []) approvalByGate.set(a.gate_id, a);

  document.getElementById('gates-list').innerHTML = Object.entries(GATE_DESCRIPTIONS)
    .map(([gateId, desc]) => {
      const rec = approvalByGate.get(gateId);
      const badge = rec
        ? rec.decision === 'approved'
          ? '<span class="badge badge-ok">ONAYLANDI</span>'
          : '<span class="badge badge-danger">REDDEDİLDİ</span>'
        : '<span class="badge badge-warn">ONAY BEKLİYOR</span>';
      return `
        <div class="gate-row">
          <div>
            <div><strong class="mono">${gateId}</strong> ${badge}</div>
            <div class="muted">${esc(desc)}</div>
            ${rec ? `<div class="muted mono">${esc(rec.selected_option)} · ${esc(rec.decided_at)}</div>` : ''}
          </div>
          <div class="gate-actions">
            <button type="button" class="btn btn-sm btn-ok" data-gate="${gateId}" data-decision="approved">Onayla</button>
            <button type="button" class="btn btn-sm btn-danger" data-gate="${gateId}" data-decision="rejected">Reddet</button>
          </div>
        </div>
      `;
    })
    .join('');

  // Pre-Flight & Drift box
  const drift = state.discovery?.drift;
  const pf = state.discovery?.preflight;
  const badgeEl = document.getElementById('drift-status-badge');
  if (!drift) {
    badgeEl.className = 'badge badge-info';
    badgeEl.textContent = 'Tarama Bekliyor';
    document.getElementById('preflight-drift-box').innerHTML =
      '<p class="muted">Üstteki alandan bir veya birden fazla repo klasör yolu girip <strong>Tara &amp; Grafik Çıkar</strong> butonuna basın.</p>';
  } else {
    badgeEl.className =
      drift.spec_status === 'HEALTHY'
        ? 'badge badge-ok'
        : drift.spec_status === 'MISSING_SPECS' || drift.spec_status === 'HIGH_DRIFT'
        ? 'badge badge-danger'
        : 'badge badge-warn';
    badgeEl.textContent = drift.spec_status;

    const brokenHtml = drift.broken_references.length
      ? `<ul>${drift.broken_references
          .slice(0, 8)
          .map((b) => `<li class="mono">${esc(b.repo)}/${esc(b.doc_file)}:${b.line} — <strong>${esc(b.reference)}</strong> (${esc(b.reason)})</li>`)
          .join('')}</ul>`
      : '<p class="muted">Kırık doküman referansı bulunmadı.</p>';

    const liveUrlHtml = pf?.layer1_live_url_warnings?.length
      ? `<div class="item-row"><div><strong>Canlı URL Uyarısı (GATE-2):</strong> ${pf.layer1_live_url_warnings
          .map((u) => `<span class="mono">${esc(u.key)} → ${esc(u.url_host)}</span>`)
          .join(', ')}</div></div>`
      : '';

    document.getElementById('preflight-drift-box').innerHTML = `
      <div class="item-row"><div><strong>GATE-3 Önerisi:</strong> ${esc(drift.gate3_recommendation)}</div></div>
      ${liveUrlHtml}
      <div class="item-row"><div><strong>Test İzolasyon Araçları:</strong> <span class="mono">${esc(pf?.layer2_test_isolation_tools?.join(', ') || 'Bulunamadı')}</span></div></div>
      <div><strong>Kırık Doküman Referansları (${drift.broken_references.length}):</strong>${brokenHtml}</div>
    `;
  }

  // Repos table
  const wrap = document.getElementById('repos-table-wrap');
  if (!repos.length) {
    wrap.innerHTML = '<p class="muted">Henüz bağlı repo taranmadı.</p>';
  } else {
    wrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Repo</th><th>Diller</th><th>Framework</th><th>Test Runner</th><th>DB / ORM</th><th>Spec / CI</th><th>Kaynak / Test</th></tr>
        </thead>
        <tbody>
          ${repos
            .map(
              (r) => `
            <tr>
              <td class="mono"><strong>${esc(r.name)}</strong></td>
              <td class="mono">${esc(r.languages.join(', ') || '-')}</td>
              <td class="mono">${esc(r.frameworks.join(', ') || '-')}</td>
              <td class="mono">${esc(r.test_runners.join(', ') || '-')}</td>
              <td class="mono">${esc(r.db_orms.join(', ') || '-')}</td>
              <td class="mono">${r.spec_files.length} spec / ${r.ci_files.length} CI</td>
              <td class="mono">${r.source_files.length} / ${r.test_files.length}</td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    `;
  }
}

function renderRoom(state) {
  const feed = document.getElementById('room-messages');
  const msgs = state.messages ?? [];
  if (!msgs.length) {
    feed.innerHTML = '<p class="muted">Ortak oda henüz boş. Tarama başlatın veya alttan LEAD asistanına yazın.</p>';
  } else {
    feed.innerHTML = msgs
      .map(
        (m) => `
      <div class="msg-card">
        <div class="msg-meta">
          <span class="badge badge-info">#${m.id}</span>
          <strong class="mono">${esc(m.sender_role)}</strong>
          <span class="muted">→</span>
          <span class="mono">${esc(m.target_role)}</span>
          <span class="badge ${m.mode === 'decision' ? 'badge-ok' : m.mode === 'escalation' ? 'badge-danger' : 'badge-warn'}">${esc(m.mode)}</span>
          <span class="muted mono">${esc(m.thread_id)}</span>
        </div>
        <div>${esc(m.body)}</div>
        ${m.evidence_refs?.length ? `<div class="muted mono">Kanıt: ${esc(m.evidence_refs.join(', '))}</div>` : ''}
      </div>
    `
      )
      .join('');
  }

  const bindings = state.provider_bindings ?? [];
  document.getElementById('bindings-list').innerHTML = bindings.length
    ? bindings
        .map(
          (b) => `
        <div class="item-row">
          <strong class="mono">${esc(b.role_id)}</strong>
          <span class="badge badge-info">${esc(b.provider)} : ${esc(b.model)}</span>
        </div>
      `
        )
        .join('')
    : '<p class="muted">Henüz rol–sağlayıcı ataması yapılmadı. Yukarıdan herhangi bir rolü anlık atayabilirsiniz.</p>';
}

function renderGraph(state) {
  const graph = state.graph;
  const svgWrap = document.getElementById('graph-svg-wrap');
  const gapsWrap = document.getElementById('gaps-table-wrap');

  if (!graph) {
    svgWrap.innerHTML = '<p class="muted">4 katmanlı grafik için önce repo taraması yapın.</p>';
    gapsWrap.innerHTML = '<p class="muted">Henüz analiz verisi yok.</p>';
    return;
  }

  const nodes = (graph.nodes ?? []).filter((n) => activeLayer === 'all' || n.layer === activeLayer);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = (graph.edges ?? []).filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));

  const layers = ['spec', 'contract', 'data', 'code'];
  const layerColors = { spec: '#a855f7', contract: '#38bdf8', data: '#f59e0b', code: '#22c55e' };
  const positions = new Map();
  const colWidth = 270;
  let maxRows = 1;

  for (let c = 0; c < layers.length; c += 1) {
    const colNodes = nodes.filter((n) => n.layer === layers[c]).slice(0, 14);
    maxRows = Math.max(maxRows, colNodes.length);
    colNodes.forEach((n, idx) => {
      positions.set(n.id, { x: 20 + c * colWidth, y: 44 + idx * 44, node: n });
    });
  }

  const width = Math.max(1080, layers.length * colWidth + 40);
  const height = Math.max(260, maxRows * 44 + 70);

  const edgeSvg = edges
    .map((e) => {
      const a = positions.get(e.from);
      const b = positions.get(e.to);
      if (!a || !b) return '';
      return `<line x1="${a.x + 115}" y1="${a.y + 14}" x2="${b.x + 115}" y2="${b.y + 14}" stroke="#475569" stroke-opacity="0.55" stroke-width="1.5" />`;
    })
    .join('');

  const headersSvg = layers
    .map(
      (l, i) =>
        `<text x="${20 + i * colWidth}" y="24" fill="${layerColors[l]}" font-size="12" font-weight="700" font-family="ui-monospace,monospace">${l.toUpperCase()}</text>`
    )
    .join('');

  const nodeSvg = [...positions.values()]
    .map(({ x, y, node }) => {
      const color = layerColors[node.layer] ?? '#94a3b8';
      const label = node.label.length > 28 ? `${node.label.slice(0, 27)}…` : node.label;
      return `
        <g>
          <rect x="${x}" y="${y}" width="230" height="28" rx="6" fill="var(--surface)" stroke="${color}" stroke-width="1.4" />
          <text x="${x + 8}" y="${y + 18}" fill="var(--ink)" font-size="11" font-family="ui-monospace,monospace">${esc(label)}</text>
        </g>
      `;
    })
    .join('');

  svgWrap.innerHTML = `<svg width="${width}" height="${height}" role="img" aria-label="4 Katmanlı Sistem Grafiği">${headersSvg}${edgeSvg}${nodeSvg}</svg>`;

  const gaps = graph.cross_boundary_gaps ?? [];
  if (!gaps.length) {
    gapsWrap.innerHTML = '<p class="muted">Çapraz sınır boşluğu tespit edilmedi (veya tek repo tarandı).</p>';
  } else {
    gapsWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Gap ID</th><th>Önem</th><th>Sınır Düğümü</th><th>Yazan Servis (Kanıt)</th><th>Okuyan Servis (Kanıt)</th><th>Açıklama</th></tr>
        </thead>
        <tbody>
          ${gaps
            .map(
              (g) => `
            <tr>
              <td class="mono"><strong>${esc(g.gap_id)}</strong></td>
              <td><span class="badge ${g.severity === 'critical' ? 'badge-danger' : 'badge-warn'}">${esc(g.severity.toUpperCase())}</span></td>
              <td class="mono">${esc(g.boundary_node)}</td>
              <td class="mono">${esc(g.writer_service)}<br/><span class="muted">${esc(g.writer_evidence)}</span></td>
              <td class="mono">${esc(g.reader_service)}<br/><span class="muted">${esc(g.reader_evidence)}</span></td>
              <td>${esc(g.explanation)}</td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    `;
  }
}

function renderBenchmark(state) {
  const wrap = document.getElementById('benchmark-wrap');
  const card = state.benchmark;
  if (!card) {
    wrap.innerHTML = '<p class="muted">Henüz A/B Benchmark koşusu yapılmadı. Benchmark Motoru çalıştığında 6 boyutlu karne burada görünecektir.</p>';
    return;
  }
  const a = card.arm_a;
  const b = card.arm_b;
  const d = card.deltas;
  wrap.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Boyut</th><th>Metrik</th><th>A Kolu (Orijinal)</th><th>B Kolu (Yeni/Optimize)</th><th>Fark</th></tr>
        </thead>
        <tbody>
          <tr><td>1. Hata Yakalama</td><td>Mutation Score</td><td class="mono">%${a.mutation.mutation_score_pct} (${a.mutation.mutants_killed}/${a.mutation.mutants_total})</td><td class="mono">%${b.mutation.mutation_score_pct} (${b.mutation.mutants_killed}/${b.mutation.mutants_total})</td><td class="mono"><strong>${d.mutation_score_delta_pct >= 0 ? '+' : ''}%${d.mutation_score_delta_pct}</strong></td></tr>
          <tr><td>2. Spec &amp; Sınır</td><td>Spec Kapsamı</td><td class="mono">%${a.spec_coverage_pct} (${a.spec_rules_covered}/${a.spec_rules_total})</td><td class="mono">%${b.spec_coverage_pct} (${b.spec_rules_covered}/${b.spec_rules_total})</td><td class="mono"><strong>${d.spec_coverage_delta_pct >= 0 ? '+' : ''}%${d.spec_coverage_delta_pct}</strong></td></tr>
          <tr><td>2. Spec &amp; Sınır</td><td>Kalan Çapraz Boşluk</td><td class="mono">${a.cross_boundary_gaps_remaining}</td><td class="mono">${b.cross_boundary_gaps_remaining}</td><td class="mono">${b.cross_boundary_gaps_remaining - a.cross_boundary_gaps_remaining}</td></tr>
          <tr><td>3. Hız &amp; Verim</td><td>Medyan Süre / Mutant-Dk</td><td class="mono">${a.median_duration_ms} ms (${a.mutants_killed_per_minute}/dk)</td><td class="mono">${b.median_duration_ms} ms (${b.mutants_killed_per_minute}/dk)</td><td class="mono">${d.duration_delta_ms >= 0 ? '+' : ''}${d.duration_delta_ms} ms</td></tr>
          <tr><td>4. Kararlılık</td><td>Flaky / Sıra Bağımlılığı</td><td class="mono">${a.flaky_detected ? 'EVET' : 'Hayır'} / ${a.order_dependent_detected ? 'EVET' : 'Hayır'}</td><td class="mono">${b.flaky_detected ? 'EVET' : 'Hayır'} / ${b.order_dependent_detected ? 'EVET' : 'Hayır'}</td><td class="mono">—</td></tr>
          <tr><td>5. Test Sağlığı</td><td>Test Smell / Over-Mocking</td><td class="mono">${a.health.total_smells} / ${a.health.over_mocking_ratio}</td><td class="mono">${b.health.total_smells} / ${b.health.over_mocking_ratio}</td><td class="mono">${d.smells_delta >= 0 ? '+' : ''}${d.smells_delta}</td></tr>
          <tr><td>6. İzolasyon</td><td>Prod SHA-256 Eşitliği</td><td class="mono">${a.prod_hash_verified ? 'Doğrulandı' : 'HATA'}</td><td class="mono">${b.prod_hash_verified ? 'Doğrulandı' : 'HATA'}</td><td class="mono">${esc(a.prod_sha256.slice(0, 12))}…</td></tr>
        </tbody>
      </table>
    </div>
  `;
}

function renderBugs(state) {
  const wrap = document.getElementById('bugs-showcase');
  const bugs = state.verified_bugs ?? [];
  if (!bugs.length) {
    wrap.innerHTML = '<p class="muted">Henüz doğrulanmış uygulama bug\'ı / spec ihlali kaydedilmedi.</p>';
    return;
  }
  wrap.innerHTML = bugs
    .map(
      (b) => `
    <div class="bug-card">
      <div class="msg-meta">
        <span class="badge badge-danger">${esc(b.severity.toUpperCase())}</span>
        <strong class="mono">${esc(b.bug_id)}</strong>
        <span class="badge badge-info">${esc(b.spec_ref)}</span>
        <span class="muted mono">Servisler: ${esc(b.affected_services.join(', '))}</span>
      </div>
      <div><strong>Beklenen (Spec):</strong> ${esc(b.expected_behavior)}</div>
      <div><strong>Gerçekleşen (Uygulama):</strong> <span class="mono">${esc(b.actual_behavior)}</span></div>
      <div class="muted mono">Test: ${esc(b.test_file)} · Komut: ${esc(b.command)} (exit ${b.exit_code})</div>
      <pre class="code-block">${esc(b.evidence_excerpt)}</pre>
    </div>
  `
    )
    .join('');
}

function renderSystem(state) {
  const providers = state.providers_installed ?? [];
  document.getElementById('providers-list').innerHTML = providers
    .map(
      (p) => `
    <div class="item-row">
      <strong class="mono">${esc(p.name)}</strong>
      <span class="badge ${p.installed ? 'badge-ok' : 'badge-warn'}">${p.installed ? esc(p.version ?? 'Kurulu') : 'Kurulu Değil'}</span>
    </div>
  `
    )
    .join('');

  const events = [...(state.events ?? [])].reverse().slice(0, 40);
  document.getElementById('events-list').innerHTML = events
    .map(
      (e) => `
    <div class="item-row">
      <div>
        <strong class="mono">#${e.id} ${esc(e.event_type)}</strong>
        <span class="muted mono">(${esc(e.actor_role)})</span>
        <div class="muted mono">${esc(JSON.stringify(e.payload))}</div>
      </div>
    </div>
  `
    )
    .join('');
}

function renderAll() {
  if (!currentState) return;
  renderOracleStamp(currentState.oracle_stamp);
  renderOverview(currentState);
  renderRoom(currentState);
  renderGraph(currentState);
  renderBenchmark(currentState);
  renderBugs(currentState);
  renderSystem(currentState);
}

// Navigation tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach((b) => {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.panel').forEach((p) => {
      const show = p.id === `panel-${target}`;
      p.classList.toggle('active', show);
      p.hidden = !show;
    });
  });
});

// Graph layer filter chips
document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    activeLayer = chip.dataset.layer;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    if (currentState) renderGraph(currentState);
  });
});

// Theme toggle
document.getElementById('theme-toggle').addEventListener('click', () => {
  const html = document.documentElement;
  html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
});

// Multi-repo scan form
document.getElementById('scan-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const raw = document.getElementById('repo-paths-input').value.trim();
  if (!raw) return;
  const repoPaths = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const btn = document.getElementById('scan-submit-btn');
  btn.disabled = true;
  try {
    const res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_paths: repoPaths }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Tarama hatası');
    showToast(`Tarama tamamlandı: ${data.discovery.repos.length} repo, ${data.graph.cross_boundary_gaps.length} çapraz sınır boşluğu.`);
    await fetchState();
  } catch (err) {
    showToast(`Hata: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

// Hard Gate Approval buttons (event delegation)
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
      summary: `${gateId} kullanıcı tarafından Web UI üzerinden ${decision} olarak işaretlendi.`,
    }),
  });
  if (res.ok) {
    showToast(`${gateId} kararı kaydedildi: ${decision}`);
    await fetchState();
  }
});

// LEAD chat message
document.getElementById('lead-message-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = document.getElementById('lead-msg-input');
  const body = input.value.trim();
  if (!body) return;
  const res = await fetch('/api/room/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  if (res.ok) {
    input.value = '';
    showToast('Mesajınız Ortak Oda üzerinden LEAD asistanına iletildi.');
    await fetchState();
  }
});

// Live Hot-Swap form
document.getElementById('hotswap-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const role_id = document.getElementById('hs-role').value;
  const provider = document.getElementById('hs-provider').value;
  const model = document.getElementById('hs-model').value.trim();
  const res = await fetch('/api/hot-swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role_id, provider, model }),
  });
  const data = await res.json();
  if (res.ok) {
    const box = document.getElementById('capsule-preview');
    box.textContent = data.capsule_prompt;
    box.classList.remove('hidden');
    showToast(`Hot-Swap tamamlandı: ${role_id} → ${provider}:${model}`);
    await fetchState();
  }
});

// Live SSE stream
const sseBadge = document.getElementById('sse-badge');
const evtSource = new EventSource('/api/events/stream');
evtSource.addEventListener('update', () => {
  fetchState();
});
evtSource.onerror = () => {
  sseBadge.className = 'status-pill status-warn';
  sseBadge.innerHTML = '<span class="dot" aria-hidden="true"></span> Yeniden Bağlanıyor';
};
evtSource.onopen = () => {
  sseBadge.className = 'status-pill status-ok';
  sseBadge.innerHTML = '<span class="dot" aria-hidden="true"></span> Canlı Bağlı';
};

fetchState();
