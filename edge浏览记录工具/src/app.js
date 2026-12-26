(() => {
  'use strict';

  const DATA = JSON.parse(document.getElementById('history-data').textContent);
  const M = DATA.meta;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MINUTE = 60 * 1000;
  const DAY = 24 * 60 * MINUTE;
  const GAP_MIN_MINUTES = 1;
  const GAP_MAX_MINUTES = 720;
  const GAP_STEP_MINUTES = 5;
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const CUTOFF_STORAGE_KEY = `edge-history:${M.month}:cutoff`;
  const GAP_STORAGE_KEY = `edge-history:${M.month}:gap`;
  const PREFERS_REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const $ = (selector, root = document) => root.querySelector(selector);
  const pad2 = (number) => String(number).padStart(2, '0');
  const formatNumber = (number) => String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const formatCompactCount = (number) => {
    if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
    if (number >= 1_000) return `${(number / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(number);
  };
  const hhmm = (minutes) => `${pad2(Math.floor(minutes / 60) % 24)}:${pad2(minutes % 60)}`;

  // All data timestamps are Beijing wall-clock time encoded as if it were UTC.
  // Using only getUTC*/toISOString keeps the report identical in every viewer timezone.
  function isoDate(localMs) {
    return new Date(localMs).toISOString().slice(0, 10);
  }

  function clockOf(localMs) {
    return new Date(localMs).toISOString().slice(11, 19);
  }

  // Visible timeline labels stop at minutes; full seconds stay in tooltips and
  // accessible descriptions.
  function minuteClockOf(localMs) {
    return new Date(localMs).toISOString().slice(11, 16);
  }

  function fullDateTime(localMs) {
    const d = new Date(localMs);
    return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${clockOf(localMs)}`;
  }

  function dateKeyToMs(key) {
    const [year, month, day] = key.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
  }

  function monthDayLong(ms) {
    const d = new Date(ms);
    return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
  }

  function formatFullRange(startMs, endMs) {
    const s = new Date(startMs);
    const e = new Date(endMs);
    const sy = s.getUTCFullYear();
    const ey = e.getUTCFullYear();
    if (sy !== ey) return `${sy}年${monthDayLong(startMs)}至${ey}年${monthDayLong(endMs)}`;
    if (sy !== M.year) return `${sy}年${monthDayLong(startMs)}至${monthDayLong(endMs)}`;
    return `${monthDayLong(startMs)}至${monthDayLong(endMs)}`;
  }

  function formatWeekShort(week) {
    const s = new Date(week.startMs);
    const e = new Date(week.startMs + 6 * DAY);
    if (s.getUTCFullYear() !== e.getUTCFullYear()) {
      return `${s.getUTCFullYear()}.${pad2(s.getUTCMonth() + 1)}.${pad2(s.getUTCDate())}–${e.getUTCFullYear()}.${pad2(e.getUTCMonth() + 1)}.${pad2(e.getUTCDate())}`;
    }
    const tail = (date) => `${pad2(date.getUTCMonth() + 1)}.${pad2(date.getUTCDate())}`;
    if (s.getUTCFullYear() !== M.year) return `${s.getUTCFullYear()}.${tail(s)}–${e.getUTCFullYear()}.${tail(e)}`;
    return `${tail(s)}–${tail(e)}`;
  }

  function parseCutoff(value) {
    if (typeof value === 'number') {
      return Number.isInteger(value) && value >= 0 && value < 1440 ? value : null;
    }
    const match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(String(value ?? '').trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  function parseGap(value) {
    if (typeof value === 'string' && value.trim() === '') return null;
    const number = Number(value);
    if (!Number.isFinite(number) || !Number.isInteger(number)) return null;
    if (number < GAP_MIN_MINUTES || number > GAP_MAX_MINUTES) return null;
    return number;
  }

  function isoWeekInfo(weekStartMs) {
    const thursday = weekStartMs + 3 * DAY;
    const year = new Date(thursday).getUTCFullYear();
    const jan4 = Date.UTC(year, 0, 4);
    const jan4Weekday = (new Date(jan4).getUTCDay() + 6) % 7; // Monday = 0
    const week1Start = jan4 - jan4Weekday * DAY;
    return { week: 1 + Math.round((thursday - week1Start) / (7 * DAY)), year };
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value === null || value === undefined || value === false) continue;
        if (name === 'class') node.className = value;
        else if (name === 'text') node.textContent = value;
        else if (name === 'dataset') {
          for (const [key, val] of Object.entries(value)) node.dataset[key] = String(val);
        } else {
          node.setAttribute(name, value === true ? '' : String(value));
        }
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
  }

  function icon(name, extraClass = '') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', extraClass ? `icon ${extraClass}` : 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  const SAFE_SCHEMES = new Set(['http:', 'https:', 'file:', 'chrome-extension:']);
  function safeHref(url) {
    try {
      const parsed = new URL(url);
      return SAFE_SCHEMES.has(parsed.protocol) ? url : null;
    } catch (_) {
      return null;
    }
  }

  function fallbackPageTitle(page) {
    try {
      const url = new URL(page.url);
      const lastSegment = url.pathname.split('/').filter(Boolean).pop() || '';
      let decoded = lastSegment;
      try { decoded = decodeURIComponent(lastSegment); } catch (_) {}
      return decoded || url.hostname || page.url;
    } catch (_) {
      return page.url;
    }
  }

  function pageTitle(page) {
    const title = (page.title || '').trim();
    return title || fallbackPageTitle(page);
  }

  // Split one site's chronologically sorted visits. A gap exactly equal to the
  // configured limit stays together; one millisecond more starts a new group.
  function splitVisitsByGap(list, gapLimitMs = M.gapLimitMinutes * MINUTE) {
    const parts = [];
    let start = 0;
    for (let i = 1; i <= list.length; i += 1) {
      const isEnd = i === list.length;
      const exceedsGap = !isEnd && list[i][0] - list[i - 1][0] > gapLimitMs;
      if (isEnd || exceedsGap) {
        parts.push(list.slice(start, i));
        start = i;
      }
    }
    return parts;
  }

  // Closed windows: touching endpoints overlap. Each lane is internally non-overlapping.
  function clusterIntervals(groups) {
    const components = [];
    let current = null;
    for (const group of groups) {
      if (!current || group.startMs > current.maxEndMs) {
        current = { groups: [], maxEndMs: group.endMs };
        components.push(current);
      }
      current.groups.push(group);
      if (group.endMs > current.maxEndMs) current.maxEndMs = group.endMs;
    }

    const clusters = [];
    for (const component of components) {
      const lanes = [];
      const laneEnds = [];
      for (const group of component.groups) {
        let laneIndex = -1;
        for (let i = 0; i < laneEnds.length; i += 1) {
          if (laneEnds[i] < group.startMs) {
            laneIndex = i;
            break;
          }
        }
        if (laneIndex === -1) {
          laneIndex = laneEnds.length;
          laneEnds.push(group.endMs);
          lanes.push([]);
        } else {
          laneEnds[laneIndex] = group.endMs;
        }
        lanes[laneIndex].push(group);
      }
      clusters.push({
        groups: component.groups,
        lanes,
        laneCount: lanes.length,
        startMs: component.groups[0].startMs,
        endMs: component.maxEndMs,
        visitsCount: component.groups.reduce((sum, group) => sum + group.visits.length, 0),
      });
    }
    return clusters;
  }

  /**
   * Build one day-boundary / gap-limit timeline model from the already
   * title-deduplicated visits embedded in the file.
   */
  function buildReport(cutoffMinutes, gapMinutes = M.gapLimitMinutes) {
    const shift = cutoffMinutes * MINUTE;
    const gapLimitMs = gapMinutes * MINUTE;
    const buckets = new Map();
    for (const visit of DATA.visits) {
      const key = isoDate(visit[0] - shift);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(visit);
    }

    const days = [];
    const weekMap = new Map();
    let totalGroups = 0;
    let totalVisits = 0;
    let totalParallelClusters = 0;
    let maxLanes = 0;

    for (const [key, visits] of buckets) {
      const bySite = new Map();
      for (const visit of visits) {
        const siteId = DATA.pages[visit[1]].site;
        let list = bySite.get(siteId);
        if (!list) {
          list = [];
          bySite.set(siteId, list);
        }
        list.push(visit);
      }

      const groups = [];
      for (const [siteId, list] of bySite) {
        for (const part of splitVisitsByGap(list, gapLimitMs)) {
          groups.push({
            siteId,
            startMs: part[0][0],
            endMs: part[part.length - 1][0],
            visits: part,
          });
        }
      }
      groups.sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs) || (a.siteId - b.siteId));

      const clusters = clusterIntervals(groups);
      for (const cluster of clusters) {
        if (cluster.laneCount > 1) totalParallelClusters += 1;
        if (cluster.laneCount > maxLanes) maxLanes = cluster.laneCount;
      }

      const dayMs = dateKeyToMs(key);
      const weekday = new Date(dayMs).getUTCDay();
      const day = {
        key,
        ms: dayMs,
        weekday,
        visitsCount: visits.length,
        siteCount: bySite.size,
        groupCount: groups.length,
        parallelClusterCount: clusters.filter((cluster) => cluster.laneCount > 1).length,
        groups,
        clusters,
      };
      days.push(day);
      totalGroups += groups.length;
      totalVisits += visits.length;

      const weekStartMs = dayMs - ((weekday + 6) % 7) * DAY;
      const weekKey = isoDate(weekStartMs);
      let week = weekMap.get(weekKey);
      if (!week) {
        week = { key: weekKey, startMs: weekStartMs, days: [] };
        weekMap.set(weekKey, week);
      }
      week.days.push(day);
    }

    days.sort((a, b) => a.ms - b.ms);
    const weeks = [...weekMap.values()]
      .sort((a, b) => a.startMs - b.startMs)
      .map((week) => {
        week.days.sort((a, b) => a.ms - b.ms);
        const info = isoWeekInfo(week.startMs);
        return {
          key: week.key,
          startMs: week.startMs,
          weekEndMs: week.startMs + 6 * DAY,
          week: info.week,
          weekYear: info.year,
          days: week.days,
          visitsCount: week.days.reduce((sum, day) => sum + day.visitsCount, 0),
          groupCount: week.days.reduce((sum, day) => sum + day.groupCount, 0),
        };
      });

    return {
      days,
      weeks,
      totalGroups,
      totalVisits,
      totalDays: days.length,
      totalParallelClusters,
      maxLanes,
    };
  }

  function resolveDayKey(days, preferredKey) {
    if (!days.length) return null;
    if (!preferredKey) return days[days.length - 1].key;
    const target = dateKeyToMs(preferredKey);
    let best = days[0];
    let bestDistance = Math.abs(best.ms - target);
    for (let i = 1; i < days.length; i += 1) {
      const distance = Math.abs(days[i].ms - target);
      if (distance < bestDistance || (distance === bestDistance && days[i].ms > best.ms)) {
        best = days[i];
        bestDistance = distance;
      }
    }
    return best.key;
  }

  function createSiteIcon(site) {
    const wrap = el('span', { class: 'site-icon', 'aria-hidden': 'true' });
    if (site.tone !== undefined) wrap.dataset.tone = String(site.tone);
    if (site.icon) {
      const img = document.createElement('img');
      img.alt = '';
      img.width = 24;
      img.height = 24;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => wrap.classList.add('no-icon'));
      img.src = site.icon;
      wrap.append(img);
    } else {
      wrap.classList.add('no-icon');
    }
    wrap.append(el('span', { class: 'site-icon__mono', text: site.monogram || '·' }));
    return wrap;
  }

  function appendTimeParts(parent, localMs, dayKey) {
    if (isoDate(localMs) > dayKey) parent.append(el('span', { class: 'next-day', text: '次日' }));
    parent.append(document.createTextNode(minuteClockOf(localMs)));
  }

  function formatRangePlain(startMs, endMs, dayKey) {
    const startNext = isoDate(startMs) > dayKey;
    const endNext = isoDate(endMs) > dayKey;
    if (startMs === endMs) return `${startNext ? '次日 ' : ''}${minuteClockOf(startMs)}`;
    if (startNext && endNext) return `次日 ${minuteClockOf(startMs)} → ${minuteClockOf(endMs)}`;
    return `${startNext ? '次日 ' : ''}${minuteClockOf(startMs)} → ${endNext ? '次日 ' : ''}${minuteClockOf(endMs)}`;
  }

  function groupAriaTime(group) {
    if (group.visits.length === 1) return `访问时间 ${fullDateTime(group.startMs)}`;
    return `从 ${fullDateTime(group.startMs)} 到 ${fullDateTime(group.endMs)}`;
  }

  function buildGroupTime(group, dayKey) {
    const wrap = el('span', { class: 'group-time' });
    const count = group.visits.length;
    const startNext = isoDate(group.startMs) > dayKey;
    const endNext = isoDate(group.endMs) > dayKey;
    if (count === 1) {
      appendTimeParts(wrap, group.startMs, dayKey);
    } else if (startNext && endNext) {
      wrap.append(el('span', { class: 'next-day', text: '次日' }), document.createTextNode(minuteClockOf(group.startMs)));
      wrap.append(el('span', { class: 'time-arrow', text: '→', 'aria-hidden': 'true' }));
      wrap.append(document.createTextNode(minuteClockOf(group.endMs)));
    } else {
      appendTimeParts(wrap, group.startMs, dayKey);
      wrap.append(el('span', { class: 'time-arrow', text: '→', 'aria-hidden': 'true' }));
      appendTimeParts(wrap, group.endMs, dayKey);
    }
    wrap.title = count === 1
      ? `实际访问时间：${fullDateTime(group.startMs)}`
      : `实际访问时间：${fullDateTime(group.startMs)} → ${fullDateTime(group.endMs)}`;
    return wrap;
  }

  function buildGroupBody(group, dayKey) {
    const list = el('ol', { class: 'visit-list' });
    for (const visit of group.visits) {
      const [ms, pageId, profileId] = visit;
      const page = DATA.pages[pageId];
      const profileName = (M.profiles[profileId] && M.profiles[profileId].name) || '未标注';
      const timeEl = el('span', { class: 'visit-time', title: fullDateTime(ms) });
      appendTimeParts(timeEl, ms, dayKey);

      const title = pageTitle(page);
      const href = safeHref(page.url);
      const linkAttrs = {
        class: 'visit-title',
        title: title === page.url ? page.url : `${title}\n${page.url}`,
        text: title,
      };
      if (href) {
        linkAttrs.href = href;
        linkAttrs.target = '_blank';
        linkAttrs.rel = 'noopener noreferrer';
      }

      const main = el('div', { class: 'visit-main' }, el(href ? 'a' : 'span', linkAttrs));
      if (profileName !== 'Default') {
        const shortProfile = profileName.replace(/^Profile\s+/i, 'P');
        main.append(el('span', {
          class: 'profile-tag',
          title: `来自 Edge 配置：${profileName}`,
          text: shortProfile,
        }));
      }
      list.append(el('li', { class: 'visit' }, timeEl, main));
    }
    return el('div', { class: 'group-body' }, list);
  }

  function renderGroup(group, dayKey) {
    const site = DATA.sites[group.siteId];
    const count = group.visits.length;
    const details = el('details', { class: 'group', open: true });
    const summary = el('summary', {
      class: 'group-head',
      'aria-label': `${site.name}，${groupAriaTime(group)}，共 ${count} 次访问`,
    });
    summary.append(
      createSiteIcon(site),
      el('span', { class: 'group-ident' },
        el('span', { class: 'group-site', text: site.name }),
        el('span', {
          class: 'group-domain',
          text: site.domain || '',
          title: site.domainTitle || site.domain || '',
        }),
      ),
      buildGroupTime(group, dayKey),
      el('span', { class: 'group-count', text: `${count} 次` }),
      icon('chevron', 'group-chevron'),
    );
    details.append(summary, buildGroupBody(group, dayKey));
    return details;
  }

  function renderCluster(cluster, dayKey) {
    const parallel = cluster.laneCount > 1;
    const lanesEl = el('div', { class: 'lanes' });
    lanesEl.style.setProperty('--lanes', String(cluster.laneCount));
    if (parallel) {
      lanesEl.tabIndex = 0;
      lanesEl.setAttribute('role', 'group');
      lanesEl.setAttribute('aria-label', `并列 ${cluster.laneCount} 列，共 ${cluster.groups.length} 个分组，可横向滚动查看全部列`);
    }
    for (const lane of cluster.lanes) {
      const laneEl = el('div', { class: 'lane' });
      for (const group of lane) laneEl.append(renderGroup(group, dayKey));
      lanesEl.append(laneEl);
    }
    const section = el('section', {
      class: `cluster ${parallel ? 'cluster--parallel' : 'cluster--single'}`,
      'aria-label': parallel ? `并列视图，共 ${cluster.laneCount} 列，${cluster.groups.length} 个分组` : null,
    });
    if (parallel) {
      section.append(
        el('div', { class: 'cluster-head' },
          el('span', { class: 'cluster-tag' }, icon('layers'), `并列 ×${cluster.laneCount}`),
          el('span', { class: 'cluster-note', text: '时间窗交叠，按列并排 · 可横向滚动' }),
          el('span', { class: 'cluster-range', text: formatRangePlain(cluster.startMs, cluster.endMs, dayKey) }),
        ),
        lanesEl,
      );
    } else {
      section.append(lanesEl);
    }
    return section;
  }

  function setAllGroups(open) {
    for (const group of timelineRoot.querySelectorAll('details.group')) group.open = open;
  }

  function renderDayView() {
    const day = state.selectedDay;
    if (!day) {
      timelineRoot.replaceChildren(el('p', { class: 'empty-state', text: '当前设置下没有可显示的访问记录。' }));
      return;
    }
    const d = new Date(day.ms);
    const month = d.getUTCMonth() + 1;
    const dayOfMonth = d.getUTCDate();
    const weekday = WEEKDAYS[d.getUTCDay()];
    const cutoff = hhmm(state.cutoffMinutes);
    const isSpill = day.key < `${M.month}-01`;

    const title = el('h2', {
      class: 'day-title',
      id: 'dayTitle',
      'aria-label': `${month}月${dayOfMonth}日，${weekday}`,
    },
      el('span', { class: 'day-num', 'aria-hidden': 'true', text: pad2(dayOfMonth) }),
      el('span', { class: 'day-datecopy', 'aria-hidden': 'true' },
        el('span', { text: `${month}月` }),
        el('span', { class: 'day-weekday', text: weekday }),
      ),
    );

    const sep = () => el('span', { class: 'sep', 'aria-hidden': 'true', text: '·' });
    const statsParts = [
      isSpill ? el('span', {
        class: 'spill-tag',
        title: `这些访问实际发生于${M.monthNumber}月1日凌晨，按日界线计入${month}月${dayOfMonth}日。`,
        text: '上月结转',
      }) : null,
      el('span', null, el('strong', { text: formatNumber(day.visitsCount) }), ' 次访问'),
      sep(),
      el('span', null, el('strong', { text: formatNumber(day.groupCount) }), ' 组'),
      sep(),
      el('span', null, el('strong', { text: String(day.siteCount) }), ' 个网站'),
    ];
    if (day.parallelClusterCount > 0) {
      statsParts.push(sep(), el('span', null, el('strong', { text: String(day.parallelClusterCount) }), ' 处并列'));
    }
    const stats = el('p', { class: 'day-stats' }, statsParts);

    const windowEl = el('p', {
      class: 'day-window',
      title: state.cutoffMinutes === 0
        ? '自然日：00:00 至 24:00'
        : `每天从 ${cutoff} 开始，到次日 ${cutoff} 结束`,
    }, icon('clock'), state.cutoffMinutes === 0 ? '00:00 → 24:00' : `${cutoff} → 次日 ${cutoff}`);

    const header = el('header', { class: 'day-head' },
      title,
      el('div', { class: 'day-meta' }, stats, windowEl),
    );

    const expandButton = el('button', { class: 'text-btn', type: 'button', 'data-action': 'expand-all', text: '全部展开' });
    const collapseButton = el('button', { class: 'text-btn', type: 'button', 'data-action': 'collapse-all', text: '全部收起' });
    expandButton.addEventListener('click', () => setAllGroups(true));
    collapseButton.addEventListener('click', () => setAllGroups(false));

    const controls = el('div', { class: 'day-controls' },
      el('p', { class: 'day-rule' },
        icon('layers'),
        `同站间隔 ≤ ${state.gapMinutes} 分钟为一组 · 时间窗交叠并列显示`,
      ),
      el('div', { class: 'day-actions' }, expandButton, collapseButton),
    );

    const content = el('div', { class: 'day-content' });
    for (const cluster of day.clusters) content.append(renderCluster(cluster, day.key));
    if (!day.clusters.length) content.append(el('p', { class: 'empty-state', text: '这一天没有访问记录。' }));

    const article = el('section', { class: 'day', id: 'dayView', dataset: { day: day.key }, 'aria-labelledby': 'dayTitle' });
    article.append(header, controls, content);
    timelineRoot.replaceChildren(article);
  }

  const dock = $('#dateDock');
  const calZone = $('#calZone');
  const dockToggle = $('#dateDockToggle');
  const dockPanel = $('#datePanel');
  const calWeeks = $('#calWeeks');
  const dockDate = $('#dockDate');
  const dockWeekday = $('#dockWeekday');
  const dockMeta = $('#dockMeta');
  const dockHintHover = $('#dockHintHover');
  const dockHintTouch = $('#dockHintTouch');
  const cutoffSettingBtn = $('#cutoffSettingBtn');
  const cutoffPopover = $('#cutoffPopover');
  const cutoffInput = $('#cutoffInput');
  const cutoffPresets = $('#cutoffPresets');
  const cutoffSettingValue = $('#cutoffSettingValue');
  const exampleEarly = $('#exampleEarly');
  const exampleBoundary = $('#exampleBoundary');
  const gapSettingBtn = $('#gapSettingBtn');
  const gapPopover = $('#gapPopover');
  const gapInput = $('#gapInput');
  const gapPresets = $('#gapPresets');
  const gapSettingValue = $('#gapSettingValue');
  const gapMinus = $('#gapMinus');
  const gapPlus = $('#gapPlus');
  const timelineRoot = $('#timelineRoot');
  const ruleLive = $('#ruleLive');
  const viewLive = $('#viewLive');

  function readStored(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (_) {}
  }

  const parsedCutoff = parseCutoff(readStored(CUTOFF_STORAGE_KEY));
  const parsedGap = parseGap(readStored(GAP_STORAGE_KEY));
  const state = {
    cutoffMinutes: parsedCutoff === null ? parseCutoff(M.defaultCutoffMinutes) ?? 240 : parsedCutoff,
    gapMinutes: parsedGap === null ? parseGap(M.gapLimitMinutes) ?? 30 : parsedGap,
    report: null,
    dayMap: new Map(),
    selectedDayKey: null,
    selectedDay: null,
  };
  const dockState = { pinned: false, hovered: false };
  const settingsState = { active: null };

  function updateExamples() {
    const cutoff = state.cutoffMinutes;
    const resultFor = (hour) => {
      const actualMs = Date.UTC(M.year, M.monthNumber - 1, 11, hour, 0, 0);
      const d = new Date(actualMs - cutoff * MINUTE);
      return `计入 ${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
    };
    exampleEarly.textContent = resultFor(1);
    exampleBoundary.textContent = resultFor(3);
  }

  function syncCutoffUi() {
    const value = hhmm(state.cutoffMinutes);
    if (cutoffInput.value !== value) cutoffInput.value = value;
    cutoffSettingValue.textContent = value;
    cutoffSettingBtn.setAttribute('aria-label', `每日结束时间，当前 ${value}。点击修改。`);
    cutoffSettingBtn.title = `每日结束时间：${value}`;
    for (const button of cutoffPresets.querySelectorAll('.preset')) {
      const active = Number(button.dataset.minute) === state.cutoffMinutes;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function syncGapUi() {
    const valueText = `${state.gapMinutes} 分钟`;
    if (gapInput.value !== String(state.gapMinutes)) gapInput.value = String(state.gapMinutes);
    gapSettingValue.textContent = valueText;
    gapSettingBtn.setAttribute('aria-label', `连续访问间隔，当前 ${valueText}。点击修改。`);
    gapSettingBtn.title = `连续访问间隔：${valueText}`;
    for (const button of gapPresets.querySelectorAll('.preset')) {
      const active = Number(button.dataset.gap) === state.gapMinutes;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function updateDockSummary() {
    const day = state.selectedDay;
    if (!day) return;
    const d = new Date(day.ms);
    dockDate.textContent = `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
    dockWeekday.textContent = WEEKDAYS[d.getUTCDay()];
    dockMeta.textContent = `${formatNumber(day.visitsCount)} 次 · ${day.groupCount} 组`;
  }

  function syncDock() {
    const open = dockState.pinned || dockState.hovered;
    dock.classList.toggle('is-open', open);
    dockPanel.inert = !open;
    dockPanel.setAttribute('aria-hidden', String(!open));
    dockToggle.setAttribute('aria-expanded', String(open));

    dockHintHover.textContent = open ? (dockState.pinned ? '点击收起' : '点击固定') : '悬停展开';
    dockHintTouch.textContent = open ? '点击收起' : '点击展开';

    const day = state.selectedDay;
    const current = day ? `${dockDate.textContent} ${dockWeekday.textContent}，${dockMeta.textContent}` : '未选择日期';
    dockToggle.setAttribute('aria-label', open
      ? `浏览日历，当前显示 ${current}。日期选择已展开，按 Escape 收起。`
      : `浏览日历，当前显示 ${current}。按下或悬停展开日期选择。`);
  }

  function renderCalendar(report) {
    const fragment = document.createDocumentFragment();
    for (const week of report.weeks) {
      const row = el('div', { class: 'cal-week' });
      const label = el('div', { class: 'cal-week__label' },
        el('span', { class: 'cal-week__no', text: `第${week.week}周` }),
        el('span', { class: 'cal-week__range', text: formatWeekShort(week) }),
      );
      const cells = el('div', {
        class: 'cal-week__days',
        role: 'group',
        'aria-label': `第 ${week.week} 周，${formatFullRange(week.startMs, week.weekEndMs)}`,
      });
      for (let offset = 0; offset < 7; offset += 1) {
        const ms = week.startMs + offset * DAY;
        const key = isoDate(ms);
        const date = new Date(ms);
        const day = state.dayMap.get(key);
        const outside = !key.startsWith(`${M.month}-`);
        if (day) {
          const selected = state.selectedDayKey === key;
          const dayNumber = pad2(date.getUTCDate());
          const countText = formatCompactCount(day.visitsCount);
          const dateLabel = `${date.getUTCMonth() + 1}月${date.getUTCDate()}日，${WEEKDAYS[date.getUTCDay()]}`;
          const classes = `cal-day${selected ? ' is-active' : ''}${outside ? ' cal-day--outside' : ''}${key === M.today ? ' is-today' : ''}`;
          const button = el('button', {
            class: classes,
            type: 'button',
            dataset: { day: key },
            'aria-pressed': selected ? 'true' : 'false',
            'aria-label': `${dateLabel}，${formatNumber(day.visitsCount)} 次访问${selected ? '，当前显示' : ''}`,
            title: `${dateLabel} · ${formatNumber(day.visitsCount)} 次访问 · ${day.groupCount} 组`,
          });
          if (outside) button.append(el('span', { class: 'cal-day__month', text: `${date.getUTCMonth() + 1}月` }));
          button.append(
            el('span', { class: 'cal-day__num', text: dayNumber }),
            el('span', { class: 'cal-day__count', text: countText }),
          );
          cells.append(button);
        } else {
          const empty = el('span', {
            class: `cal-day cal-day--empty${outside ? ' cal-day--outside' : ''}`,
            'aria-hidden': 'true',
          });
          if (outside) empty.append(el('span', { class: 'cal-day__month', text: `${date.getUTCMonth() + 1}月` }));
          empty.append(el('span', { class: 'cal-day__num', text: pad2(date.getUTCDate()) }));
          cells.append(empty);
        }
      }
      row.append(label, cells);
      fragment.append(row);
    }
    calWeeks.replaceChildren(fragment);
  }

  function settingEntries() {
    return [
      { name: 'cutoff', button: cutoffSettingBtn, popover: cutoffPopover, input: cutoffInput },
      { name: 'gap', button: gapSettingBtn, popover: gapPopover, input: gapInput },
    ];
  }

  function syncSettingsUi() {
    for (const entry of settingEntries()) {
      const open = settingsState.active === entry.name;
      entry.popover.classList.toggle('is-open', open);
      entry.popover.inert = !open;
      entry.popover.setAttribute('aria-hidden', String(!open));
      entry.button.setAttribute('aria-expanded', String(open));
    }
    dock.classList.toggle('has-popover', Boolean(settingsState.active));
  }

  function closeSettings({ focus = false } = {}) {
    const activeName = settingsState.active;
    if (!activeName) return;
    settingsState.active = null;
    syncSettingsUi();
    if (focus) {
      const entry = settingEntries().find((item) => item.name === activeName);
      if (entry) entry.button.focus({ preventScroll: true });
    }
  }

  function toggleSetting(name) {
    if (settingsState.active === name) {
      closeSettings({ focus: true });
      return;
    }
    // Only one floating surface is open at a time.
    dockState.pinned = false;
    dockState.hovered = false;
    syncDock();
    settingsState.active = name;
    syncSettingsUi();
    const entry = settingEntries().find((item) => item.name === name);
    if (entry) {
      requestAnimationFrame(() => {
        try {
          entry.input.focus({ preventScroll: true });
          if (name === 'gap') entry.input.select();
        } catch (_) {}
      });
    }
  }

  function refreshReport({ announceCutoff = false, announceGap = false } = {}) {
    const report = buildReport(state.cutoffMinutes, state.gapMinutes);
    state.report = report;
    state.dayMap = new Map(report.days.map((day) => [day.key, day]));
    const resolved = resolveDayKey(report.days, state.selectedDayKey);
    state.selectedDayKey = resolved;
    state.selectedDay = resolved ? state.dayMap.get(resolved) : null;

    renderCalendar(report);
    renderDayView();
    updateExamples();
    syncCutoffUi();
    syncGapUi();
    updateDockSummary();
    syncDock();

    if (announceCutoff) {
      const selected = state.selectedDay;
      const dayNote = selected ? `，当前显示 ${monthDayLong(selected.ms)}（${selected.visitsCount} 次访问）` : '';
      ruleLive.textContent = `每日结束时间已设为 ${hhmm(state.cutoffMinutes)}，已重新分组为 ${formatNumber(report.totalGroups)} 个分组、${report.totalDays} 个记录日${dayNote}。`;
    } else if (announceGap) {
      ruleLive.textContent = `连续访问间隔已设为 ${state.gapMinutes} 分钟，已重新分组为 ${formatNumber(report.totalGroups)} 个分组。`;
    }
  }

  function selectDay(key, { scroll = true } = {}) {
    if (!state.dayMap.has(key)) return false;
    closeSettings();
    state.selectedDayKey = key;
    state.selectedDay = state.dayMap.get(key);
    dockState.pinned = false;
    dockState.hovered = false;
    syncDock();
    renderCalendar(state.report);
    renderDayView();
    updateDockSummary();
    syncDock();
    try { dockToggle.focus({ preventScroll: true }); } catch (_) { dockToggle.focus(); }
    const day = state.selectedDay;
    const d = new Date(day.ms);
    viewLive.textContent = `已切换到 ${d.getUTCMonth() + 1}月${d.getUTCDate()}日，${WEEKDAYS[d.getUTCDay()]}，共 ${formatNumber(day.visitsCount)} 次访问，${day.groupCount} 个分组。`;
    if (scroll) window.scrollTo({ top: 0, behavior: PREFERS_REDUCED ? 'auto' : 'smooth' });
    return true;
  }

  function setCutoff(minutes) {
    const normalized = parseCutoff(minutes);
    if (normalized === null) return false;
    if (normalized === state.cutoffMinutes) {
      syncCutoffUi();
      return true;
    }
    state.cutoffMinutes = normalized;
    store(CUTOFF_STORAGE_KEY, hhmm(normalized));
    refreshReport({ announceCutoff: true });
    return true;
  }

  function setGap(minutes) {
    const normalized = parseGap(minutes);
    if (normalized === null) return false;
    if (normalized === state.gapMinutes) {
      syncGapUi();
      return true;
    }
    state.gapMinutes = normalized;
    store(GAP_STORAGE_KEY, String(normalized));
    refreshReport({ announceGap: true });
    return true;
  }

  calZone.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'touch') return;
    if (settingsState.active) closeSettings();
    dockState.hovered = true;
    syncDock();
  });
  calZone.addEventListener('pointerleave', (event) => {
    if (event.pointerType === 'touch') return;
    dockState.hovered = false;
    syncDock();
  });
  dockToggle.addEventListener('click', () => {
    closeSettings();
    if (dockState.pinned) {
      dockState.pinned = false;
      dockState.hovered = false;
    } else {
      dockState.pinned = true;
    }
    syncDock();
  });
  cutoffSettingBtn.addEventListener('click', () => toggleSetting('cutoff'));
  gapSettingBtn.addEventListener('click', () => toggleSetting('gap'));
  document.addEventListener('pointerdown', (event) => {
    if (dock.contains(event.target)) return;
    closeSettings();
    if (dockState.pinned || dockState.hovered) {
      dockState.pinned = false;
      dockState.hovered = false;
      syncDock();
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (settingsState.active) {
      event.preventDefault();
      closeSettings({ focus: true });
      return;
    }
    if (!(dockState.pinned || dockState.hovered)) return;
    event.preventDefault();
    dockState.pinned = false;
    dockState.hovered = false;
    syncDock();
    dockToggle.focus({ preventScroll: true });
  });
  calWeeks.addEventListener('click', (event) => {
    const button = event.target.closest('button.cal-day');
    if (!button || !calWeeks.contains(button)) return;
    selectDay(button.dataset.day);
  });

  cutoffInput.addEventListener('input', () => {
    const minutes = parseCutoff(cutoffInput.value);
    if (minutes !== null) setCutoff(minutes);
  });
  cutoffInput.addEventListener('change', () => {
    const minutes = parseCutoff(cutoffInput.value);
    if (minutes !== null) setCutoff(minutes);
    else cutoffInput.value = hhmm(state.cutoffMinutes);
  });
  cutoffInput.addEventListener('blur', () => {
    if (parseCutoff(cutoffInput.value) === null) cutoffInput.value = hhmm(state.cutoffMinutes);
  });
  cutoffPresets.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-minute]');
    if (!button) return;
    setCutoff(Number(button.dataset.minute));
  });

  gapInput.addEventListener('input', () => {
    const minutes = parseGap(gapInput.value);
    if (minutes !== null) setGap(minutes);
  });
  gapInput.addEventListener('change', () => {
    const minutes = parseGap(gapInput.value);
    if (minutes !== null) setGap(minutes);
    else gapInput.value = String(state.gapMinutes);
  });
  gapInput.addEventListener('blur', () => {
    if (parseGap(gapInput.value) === null) gapInput.value = String(state.gapMinutes);
  });
  gapPresets.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-gap]');
    if (!button) return;
    setGap(Number(button.dataset.gap));
  });
  gapMinus.addEventListener('click', () => setGap(Math.max(GAP_MIN_MINUTES, state.gapMinutes - GAP_STEP_MINUTES)));
  gapPlus.addEventListener('click', () => setGap(Math.min(GAP_MAX_MINUTES, state.gapMinutes + GAP_STEP_MINUTES)));

  syncSettingsUi();
  refreshReport();

  // A small read-only surface for automated checks; it does not affect the page.
  window.__EDGE_REPORT__ = {
    buildReport,
    getState: () => ({
      cutoffMinutes: state.cutoffMinutes,
      gapMinutes: state.gapMinutes,
      selectedDayKey: state.selectedDayKey,
      selectedDay: state.selectedDay,
      report: state.report,
      dock: { pinned: dockState.pinned, hovered: dockState.hovered, open: dockState.pinned || dockState.hovered },
      setting: settingsState.active,
    }),
    selectDay,
    setCutoff,
    setGap,
    parseCutoff,
    parseGap,
    isoWeekInfo,
    resolveDayKey,
    splitVisitsByGap,
    clusterIntervals,
  };
})();
