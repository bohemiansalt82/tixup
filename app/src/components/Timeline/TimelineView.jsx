import { useRef, useState, useEffect, useCallback, memo } from 'react';
import { CENTER_PX, VIRTUAL_WIDTH, INITIAL_PAN_OFFSET, CELL_WIDTH } from '../../constants';
import { toVisualLeft, toVisualWidth, parseSafePx, snapToGrid, toStoredLeft, toStoredWidth } from '../../utils/timeline';
import { useTimelineScroll } from '../../hooks/useTimelineScroll';
import { useTimelineDrag } from '../../hooks/useTimelineDrag';

const VIEW_PRESETS = { month: 20, week: 48, day: 80 };

const SIDEBAR_WIDTH = 459; // Figma 37635:4541: 40px select column + 419px
const EDGE_ARROW_SIZE = 20; // keep in sync with .timeline-edge-arrow
const EDGE_ARROW_INSET = 6;

// isLocked(id): a Tix in a box I may only view (Box permissions) — its bar cannot be dragged.
export function TimelineView({ tasks, exitingIds, newIds, collapsingParentIds, expandingParentIds, onSaveBarPositions, isLocked }) {
  const [selectedIds, setSelectedIds] = useState(new Set());
  const viewportRef = useRef(null);
  const tbodyRef = useRef(null);
  const daysHeaderRef = useRef(null);
  const gridBackRef = useRef(null);
  const floatingLabelsRef = useRef(null);
  const todayRef = useRef(null);
  const fixedMasterRef = useRef(null);
  const panOffsetRef = useRef(INITIAL_PAN_OFFSET);
  const cellWidthRef = useRef(CELL_WIDTH);
  const isDraggingRef = useRef(false);
  const isResizingRef = useRef(false);
  const initializedRef = useRef(false);
  const marqueeRef = useRef(null);      // rubber-band selection rectangle
  const marqueeAbortRef = useRef(null);

  const [cellWidth, setCellWidth] = useState(CELL_WIDTH);
  const [viewMode, setViewMode] = useState('week');

  // Notion-style edge arrows: a bar entirely outside the visible range gets a ← / → pinned to
  // that edge of its row; clicking it scrolls to the bar. Imperative like the rest of the
  // timeline (runs on every scroll frame), so it only reads style values, never layout.
  const updateEdgeArrows = useCallback(() => {
    const vp = viewportRef.current;
    const tbody = tbodyRef.current;
    if (!vp || !tbody) return;
    const visLeft = vp.scrollLeft + panOffsetRef.current;
    const visRight = visLeft + vp.clientWidth;
    tbody.querySelectorAll('.timeline-row').forEach((row) => {
      const bar = row.firstElementChild;
      const arrow = row.lastElementChild;
      if (!bar || !arrow?.classList.contains('timeline-edge-arrow')) return;
      const l = parseSafePx(bar.style.left, 0);
      const r = l + parseSafePx(bar.style.width, 0);
      const dir = r <= visLeft ? 'left' : l >= visRight ? 'right' : '';
      if (arrow.dataset.dir !== dir) arrow.dataset.dir = dir;
      if (dir) arrow.style.left = `${dir === 'left' ? visLeft + EDGE_ARROW_INSET : visRight - EDGE_ARROW_INSET - EDGE_ARROW_SIZE}px`;
    });
  }, []);

  const { renderHeader, scrollToToday, scrollToPx, scrollPrev, scrollNext, updateZoom } = useTimelineScroll({
    viewportRef, tbodyRef, daysHeaderRef, gridBackRef, floatingLabelsRef,
    todayRef, fixedMasterRef, panOffsetRef, cellWidthRef,
    isDraggingRef, isResizingRef, setCellWidth, onViewportChange: updateEdgeArrows,
  });

  // Rows / bar positions changed (edit, drag end, sync, collapse): re-check which bars are off-screen.
  useEffect(() => { updateEdgeArrows(); }, [tasks, cellWidth, updateEdgeArrows]);

  const handleTbodyClick = useCallback((e) => {
    const arrow = e.target.closest('.timeline-edge-arrow');
    const bar = arrow?.parentElement?.firstElementChild;
    if (!bar) return;
    scrollToPx(parseSafePx(bar.style.left, 0));
  }, [scrollToPx]);

  const handleViewChange = useCallback((mode) => {
    setViewMode(mode);
    updateZoom(VIEW_PRESETS[mode]);
  }, [updateZoom]);

  const { startDrag, startResize } = useTimelineDrag({
    tbodyRef, cellWidthRef, isDraggingRef, isResizingRef,
    selectedIds, setSelectedIds, onSave: onSaveBarPositions,
  });

  // Init: runs once after mount. Uses window.innerWidth since clientWidth is unreliable at mount.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;

    const saved = parseFloat(localStorage.getItem('tixup_zoom'));
    if (saved && saved >= 20 && saved <= 150) {
      cellWidthRef.current = saved;
      setCellWidth(saved);
    } else {
      localStorage.removeItem('tixup_zoom');
    }

    // Use window width minus sidebar as reliable viewport width estimate
    const vpWidth = window.innerWidth - SIDEBAR_WIDTH;
    const targetScrollLeft = VIRTUAL_WIDTH / 2 - vpWidth / 2 + 24;
    vp.scrollLeft = targetScrollLeft;

    const cw = cellWidthRef.current;
    const absLeft = targetScrollLeft + panOffsetRef.current;
    const dayOffset = Math.round((absLeft - CENTER_PX) / cw);
    console.log('[Timeline Init]', {
      windowInnerWidth: window.innerWidth,
      vpWidth,
      cellWidth: cw,
      panOffset: panOffsetRef.current,
      targetScrollLeft,
      absLeft,
      dayOffset,
      note: Math.abs(dayOffset) <= 1 ? '✅ 오늘 정중앙' : `⚠️ 오늘 기준 ${dayOffset}일 차이`,
    });

    initializedRef.current = true;
    renderHeader();
  }, []); // eslint-disable-line

  // Re-render header only after zoom changes (not on initial mount — init above handles that)
  useEffect(() => {
    if (initializedRef.current) renderHeader();
  }, [cellWidth, renderHeader]);

  const handleTbodyMouseDown = useCallback((e) => {
    // Left button only: a right-click / ctrl-click opens the browser menu, which swallows the
    // mouse-up — the bar drag or marquee then stayed glued to the pointer.
    if (e.button !== 0 || e.ctrlKey) return;
    if (e.target.closest('.timeline-edge-arrow')) { e.stopPropagation(); e.preventDefault(); return; } // click handles it
    const resizer = e.target.closest('.timeline-bar-resizer');
    const bar = e.target.closest('.timeline-bar');

    if (resizer) {
      e.stopPropagation();
      const side = resizer.classList.contains('resizer-left') ? 'left' : 'right';
      const id = bar.parentElement.getAttribute('data-group');
      if (isLocked?.(id)) return;
      let nextSelected = selectedIds;
      if (!selectedIds.has(id)) {
        const s = e.shiftKey || e.metaKey ? new Set(selectedIds) : new Set();
        s.add(id);
        nextSelected = s;
        setSelectedIds(nextSelected);
      }
      requestAnimationFrame(() => startResize(e, side, id, nextSelected));
      return;
    }

    if (!bar) {
      // Empty area: rubber-band (marquee) selection. Shift/Cmd adds to the current selection.
      e.stopPropagation();
      // preventDefault keeps the browser from moving focus, so blur a title being edited ourselves
      // (an unnamed new sub-tix is discarded on blur).
      if (document.activeElement?.tagName === 'INPUT') document.activeElement.blur();
      e.preventDefault();
      const tbody = tbodyRef.current;
      const marquee = marqueeRef.current;
      if (!tbody || !marquee) return;
      const additive = e.shiftKey || e.metaKey;
      const base = additive ? new Set(selectedIds) : new Set();
      if (!additive) setSelectedIds(new Set());

      // tbody is translated, not scaled, so client offsets map 1:1 onto its local coordinates.
      const rect = tbody.getBoundingClientRect();
      const x0 = e.clientX - rect.left;
      const y0 = e.clientY - rect.top;
      let moved = false;

      marqueeAbortRef.current?.abort();
      const ac = new AbortController();
      marqueeAbortRef.current = ac;

      const onMove = (ev) => {
        const r = tbody.getBoundingClientRect();
        const x1 = ev.clientX - r.left;
        const y1 = ev.clientY - r.top;
        if (!moved && Math.abs(x1 - x0) < 3 && Math.abs(y1 - y0) < 3) return;
        moved = true;
        const left = Math.min(x0, x1), top = Math.min(y0, y1);
        const width = Math.abs(x1 - x0), height = Math.abs(y1 - y0);
        marquee.style.display = 'block';
        marquee.style.left = `${left}px`;
        marquee.style.top = `${top}px`;
        marquee.style.width = `${width}px`;
        marquee.style.height = `${height}px`;

        const hits = new Set(base);
        tbody.querySelectorAll('.timeline-row').forEach((row) => {
          const b = row.querySelector('.timeline-bar');
          if (!b) return;
          const bl = parseSafePx(b.style.left, 0);
          const bw = parseSafePx(b.style.width, 0) || b.offsetWidth;
          const bt = row.offsetTop;
          const bh = row.offsetHeight;
          const overlap = bl < left + width && bl + bw > left && bt < top + height && bt + bh > top;
          if (overlap && !isLocked?.(row.getAttribute('data-group'))) hits.add(row.getAttribute('data-group'));
        });
        setSelectedIds(hits);
      };
      const onUp = () => {
        ac.abort();
        marqueeAbortRef.current = null;
        marquee.style.display = 'none';
        document.body.classList.remove('marquee-active');
      };
      document.body.classList.add('marquee-active');
      window.addEventListener('mousemove', onMove, { signal: ac.signal });
      window.addEventListener('mouseup', onUp, { signal: ac.signal });
      return;
    }

    e.stopPropagation();
    const id = bar.parentElement.getAttribute('data-group');
    if (isLocked?.(id)) return;
    const s = new Set(selectedIds);
    if (e.shiftKey || e.metaKey) {
      if (s.has(id)) s.delete(id); else s.add(id);
    } else {
      if (!s.has(id)) { s.clear(); s.add(id); }
    }
    setSelectedIds(s);
    requestAnimationFrame(() => startDrag(e, id, s));
  }, [selectedIds, setSelectedIds, startDrag, startResize, isLocked]);

  const handleDblClick = useCallback((e) => {
    const bar = e.target.closest('.timeline-bar');
    if (!bar) return;
    const row = bar.parentElement;
    if (row.getAttribute('data-type') !== 'parent') return;
    const id = row.getAttribute('data-group');

    const childRows = tbodyRef.current?.querySelectorAll(`[data-parent="${id}"]`);
    if (!childRows || childRows.length === 0) return;

    let minLeft = Infinity;
    let maxRight = -Infinity;
    childRows.forEach(childRow => {
      const childBar = childRow.querySelector('.timeline-bar');
      if (!childBar) return;
      const left = parseSafePx(childBar.style.left, 0);
      const width = parseSafePx(childBar.style.width, 0);
      if (left < minLeft) minLeft = left;
      if (left + width > maxRight) maxRight = left + width;
    });

    if (minLeft === Infinity) return;

    const cw = cellWidthRef.current;
    const snappedLeft = snapToGrid(minLeft, cw);
    const snappedWidth = Math.max(cw, Math.round((maxRight - minLeft) / cw) * cw);
    bar.style.left = `${snappedLeft}px`;
    bar.style.width = `${snappedWidth}px`;

    onSaveBarPositions?.([{ id, start: toStoredLeft(snappedLeft, cw), width: toStoredWidth(snappedWidth, cw) }]);
  }, [tbodyRef, cellWidthRef, onSaveBarPositions]);

  return (
    <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <div className="timeline-nav-bar">
        <div className="timeline-nav-left">
          <div id="timeline-fixed-master" ref={fixedMasterRef} />
          <div id="timeline-floating-labels" ref={floatingLabelsRef} />
        </div>
        {/* Figma Timeline View 37635:4541 "Year/ month" right: Day / Week / Month ghost buttons + ‹ Today › */}
        <div className="timeline-nav-right">
          <div className="timeline-nav-modes" role="tablist" aria-label="Zoom">
            {[['day', 'Day'], ['week', 'Week'], ['month', 'Month']].map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={viewMode === mode}
                className={`nav-ghost-btn${viewMode === mode ? ' active' : ''}`}
                onClick={() => handleViewChange(mode)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="timeline-nav-group">
            <button type="button" className="nav-ghost-btn nav-arrow-btn" onClick={scrollPrev} title="이전">
              <img src={`${import.meta.env.BASE_URL}images/icons/chevron_left.svg`} alt="" />
            </button>
            <button type="button" className="nav-ghost-btn" id="go-today-btn" onClick={scrollToToday}>Today</button>
            <button type="button" className="nav-ghost-btn nav-arrow-btn" onClick={scrollNext} title="다음">
              <img src={`${import.meta.env.BASE_URL}images/icons/chevron_right.svg`} alt="" />
            </button>
          </div>
        </div>
      </div>
      <div
        ref={viewportRef}
        className="timeline-view-viewport"
        id="viewport-container"
        style={{ flex: 1, minWidth: 0, overflowX: 'scroll', overflowY: 'auto' }}
      >
        <div className="timeline-grid-content" style={{ width: VIRTUAL_WIDTH, position: 'relative' }}>

          {/* Sticky header inside viewport so day-cell transforms work */}
          <div className="timeline-header">
            <div className="timeline-days-row" id="timeline-days-header" ref={daysHeaderRef} />
          </div>

          <div className="timeline-body">
            <div
              id="timeline-grid-back"
              ref={gridBackRef}
              style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: '2000000px', pointerEvents: 'none' }}
            />
            <div className="timeline-today-line" id="timeline-today-indicator" ref={todayRef} />
            <div id="timeline-tbody" ref={tbodyRef} onMouseDown={handleTbodyMouseDown} onClick={handleTbodyClick} onDoubleClick={handleDblClick}>
              <div className="timeline-marquee" ref={marqueeRef} aria-hidden="true" />
              {(() => {
                const collapsedParentIds = new Set(tasks.filter(t => t.collapsed).map(t => t.id));
                return tasks
                  .filter(t => {
                    if (t.type !== 'child') return true;
                    const fullyCollapsed = collapsedParentIds.has(t.parentId) && !collapsingParentIds?.has(t.parentId);
                    return !fullyCollapsed;
                  })
                  .map(task => (
                    <TimelineRow
                      key={task.id}
                      task={task}
                      cellWidth={cellWidth}
                      isExiting={exitingIds.has(task.id)}
                      isCollapsing={task.type === 'child' && collapsingParentIds?.has(task.parentId)}
                      isNew={newIds.has(task.id) || (task.type === 'child' && expandingParentIds?.has(task.parentId))}
                      isSelected={selectedIds.has(task.id)}
                    />
                  ));
              })()}
            </div>
          </div>

        </div>
      </div>
    </div>
  );
}

const TimelineRow = memo(function TimelineRow({ task, cellWidth, isExiting, isCollapsing, isNew, isSelected }) {
  const isParent = task.type === 'parent';
  const visualLeft = toVisualLeft(task.start, cellWidth);
  const visualWidth = toVisualWidth(task.width, cellWidth);

  const animClass = isExiting ? 'tix-anim-exit' : isCollapsing ? 'tix-collapsing' : isNew ? 'tix-anim-enter' : '';

  const rowCls = [
    'timeline-row',
    !isParent ? 'grid-child-row' : '',
    task.collapsed ? 'collapsed' : '',
    animClass,
  ].filter(Boolean).join(' ');

  const barCls = [
    'timeline-bar',
    `timeline-bar-${task.status}`,
    isSelected ? 'selected' : '',
    isExiting ? 'tix-anim-exit' : isNew ? 'tix-anim-enter' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={rowCls} data-group={task.id} data-type={task.type} data-parent={task.parentId || undefined}>
      <div className={barCls} style={{ left: visualLeft, width: visualWidth }}>
        <div className="timeline-bar-resizer resizer-left" />
        <span className="timeline-bar-label">{task.title}</span>
        <div className="timeline-bar-resizer resizer-right" />
      </div>
      {/* Shown / placed by TimelineView.updateEdgeArrows when the bar is off-screen (data-dir). */}
      <button type="button" className="timeline-edge-arrow" title={`${task.title || 'Tix'}(으)로 이동`} aria-label="바로 이동" tabIndex={-1}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8M6.5 2.5 10 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
    </div>
  );
});
