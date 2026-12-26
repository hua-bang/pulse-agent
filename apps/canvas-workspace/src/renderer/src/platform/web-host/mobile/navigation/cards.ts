import type { CanvasSaveData } from '../../../../../../shared/canvas';
import {
  type CardFilter,
  filterContentNodes,
  renderCardHtml,
  renderCardsEmptyHtml,
  renderFilterChipsHtml,
  resolveCardFilterClick,
} from '../../mobileCardsRender';
import { bindMobileCardSearch } from '../readerActions';
import { replaceChildrenFromHtml } from './domHtml';

export function bindCardGrid(host: HTMLElement, canEdit: boolean, data: () => CanvasSaveData | null) {
  let activeFilter: CardFilter = { kind: 'all' };
  const cardsOverlay = host.querySelector<HTMLElement>('[data-h5-view="cards"]')!;
  const filtersEl = host.querySelector<HTMLElement>('[data-h5-filters]')!;
  const cardsEl = host.querySelector<HTMLElement>('[data-h5-cards]')!;
  const searchInput = host.querySelector<HTMLInputElement>('#pulse-h5-search')!;
  function renderCardsGrid(rebuildFilters = true) {
    const nodes = data()?.nodes ?? [];
    const frames = nodes.filter((n) => n.type === 'frame');
    const contentNodes = nodes.filter((n) => n.type !== 'frame');
    const currentFilter = activeFilter;
    if (
      (currentFilter.kind === 'type' && !contentNodes.some((n) => n.type === currentFilter.type)) ||
      (currentFilter.kind === 'frame' && !frames.some((f) => f.id === currentFilter.frameId))
    ) {
      activeFilter = { kind: 'all' };
    }
    const hasNoCards = contentNodes.length === 0;
    cardsOverlay.classList.toggle('is-empty-workspace', hasNoCards);
    filtersEl.hidden = hasNoCards;
    if (rebuildFilters && !hasNoCards) {
      const prevScrollLeft = filtersEl.scrollLeft;
      replaceChildrenFromHtml(filtersEl, renderFilterChipsHtml(contentNodes, frames, activeFilter));
      filtersEl.scrollLeft = prevScrollLeft;
    }

    const searchQuery = searchInput.value;
    const filtered = filterContentNodes(contentNodes, frames, activeFilter, searchQuery);

    if (filtered.length === 0) {
      cardsEl.className = 'pulse-h5-masonry is-empty';
      replaceChildrenFromHtml(
        cardsEl,
        renderCardsEmptyHtml(Boolean(searchQuery.trim()) || activeFilter.kind !== 'all', canEdit),
      );
      return;
    }
    cardsEl.className = 'pulse-h5-masonry';
    replaceChildrenFromHtml(cardsEl, filtered.map((n) => renderCardHtml(n, frames)).join(''));
  }

  filtersEl.addEventListener('click', (event) => {
    const next = resolveCardFilterClick(event.target as Element | null);
    if (!next) return;
    activeFilter = next;
    renderCardsGrid();
  });

  bindMobileCardSearch(searchInput, cardsEl, () => renderCardsGrid(false));
  return {
    cardsEl,
    renderCardsGrid,
    state: () => ({ filter: activeFilter, search: searchInput.value }),
    restore(state?: { filter: CardFilter; search: string }) {
      activeFilter = state?.filter ?? { kind: 'all' };
      searchInput.value = state?.search ?? '';
      renderCardsGrid();
    },
  };
}
