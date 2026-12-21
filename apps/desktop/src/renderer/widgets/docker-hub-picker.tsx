import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, Download, Globe, RefreshCw, Search, ShieldAlert, Star, Tag, X,
} from 'lucide-react';
import type {
  Bridge, ImageBuildProxy, ImageBuildSpec, ImageHubRepoItem, ImageHubRole,
  ImageHubSearchResult, ImageHubTagItem, ImageHubTagsResult, ImageProjectKind,
  ImageTargetArch,
} from '@relaydock/protocol';
import { Button, Empty, Notice, faultText, formatBytes, formatDate } from './ui';
import {
  defaultSpec, extractHubRepository, formatHubCount, formatProxySummary,
  projectKindLabels, recommendedBaseImagesFor, redactSecretText, sanitizeImageSpec,
} from './image-meta';

export interface DockerHubPickerDialogProps {
  open: boolean;
  role: ImageHubRole;
  projectKind: ImageProjectKind;
  targetArch: ImageTargetArch;
  currentImage: string;
  sourceName?: string;
  detectedRuntime?: string;
  javaBuildTool?: 'maven' | 'gradle';
  javaPackaging?: 'jar' | 'war';
  proxy?: ImageBuildProxy;
  proxyPassword?: string;
  initialRecommended?: ImageHubRepoItem[];
  api: Bridge;
  onSelect: (imageRef: string) => void;
  onDismiss: () => void;
}

const HUB_PAGE_SIZE = 20;

export function DockerHubPickerDialog(props: DockerHubPickerDialogProps) {
  if (!props.open) return null;
  return <DockerHubPickerModal {...props} />;
}

function DockerHubPickerModal({
  role, projectKind, targetArch, currentImage, sourceName, detectedRuntime,
  javaBuildTool, javaPackaging, proxy, proxyPassword, initialRecommended,
  api, onSelect, onDismiss,
}: DockerHubPickerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchSeqRef = useRef(0);
  const tagsSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const initialTagsLoadedRef = useRef(false);
  const lastTagQueryRef = useRef('');

  const fallbackRecommended = useMemo(
    () => (initialRecommended?.length
      ? initialRecommended
      : recommendedBaseImagesFor(projectKind, role, detectedRuntime, javaBuildTool, javaPackaging)),
    [detectedRuntime, initialRecommended, javaBuildTool, javaPackaging, projectKind, role],
  );

  // Sanitize proxy once for safe RPC usage; never attach raw passwords inside spec/proxy URLs.
  const { cleanProxy, oneTimePassword, proxySummary } = useMemo(() => {
    const tempSpec: ImageBuildSpec = {
      ...defaultSpec(),
      projectKind,
      targetArch,
      ...(proxy ? { proxy } : {}),
    };
    const sanitized = sanitizeImageSpec(tempSpec, { dropInvalidNetwork: true }).proxy;
    const pwd = sanitized?.mode === 'custom' && proxyPassword ? proxyPassword : undefined;
    return {
      cleanProxy: sanitized,
      oneTimePassword: pwd,
      proxySummary: formatProxySummary(sanitized, { hasOneTimePassword: Boolean(pwd) }),
    };
  }, [projectKind, proxy, proxyPassword, targetArch]);

  const redactError = useCallback(
    (err: unknown) => redactSecretText(faultText(err), [oneTimePassword, proxyPassword]),
    [oneTimePassword, proxyPassword],
  );

  const [repoInput, setRepoInput] = useState('');
  const [activeRepoQuery, setActiveRepoQuery] = useState('');
  const [repoResult, setRepoResult] = useState<ImageHubSearchResult>();
  const [repoItems, setRepoItems] = useState<ImageHubRepoItem[]>(fallbackRecommended);
  const [repoLoading, setRepoLoading] = useState(false);
  const [repoError, setRepoError] = useState('');

  const [selectedRepo, setSelectedRepo] = useState<ImageHubRepoItem>();
  const [tagInput, setTagInput] = useState('');
  const [onlySupported, setOnlySupported] = useState(true);
  const [tagsResult, setTagsResult] = useState<ImageHubTagsResult>();
  const [tags, setTags] = useState<ImageHubTagItem[]>([]);
  const [tagsPage, setTagsPage] = useState(1);
  const [tagsLoading, setTagsLoading] = useState(false);
  const [tagsLoadingMore, setTagsLoadingMore] = useState(false);
  const [tagsError, setTagsError] = useState('');
  const [selectedTagRef, setSelectedTagRef] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    const el = dialogRef.current;
    const trigger = document.activeElement;
    if (el) el.showModal();
    return () => {
      mountedRef.current = false;
      if (el?.open) el.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  const isTagIncompatible = useCallback(
    (tag: ImageHubTagItem) => !tag.supportsTargetArch && !tag.archUnknown,
    [],
  );

  const fetchTags = useCallback(async (
    repository: string,
    query: string,
    page: number,
    append: boolean,
  ) => {
    const seq = ++tagsSeqRef.current;
    if (append) setTagsLoadingMore(true);
    else {
      setTagsLoading(true);
      setTagsError('');
    }
    try {
      const res = await api.call('image.hub.tags', {
        repository,
        ...(query ? { query } : {}),
        targetArch,
        page,
        pageSize: HUB_PAGE_SIZE,
        ...(cleanProxy ? { proxy: cleanProxy } : {}),
        ...(oneTimePassword ? { proxyPassword: oneTimePassword } : {}),
      });
      if (!mountedRef.current || seq !== tagsSeqRef.current) return;
      setTagsResult(res);
      setTagsPage(res.page || page);
      setTagsError('');
      setTags(prev => {
        if (!append) return res.tags;
        const seen = new Set(prev.map(t => t.fullRef || t.name));
        return [...prev, ...res.tags.filter(t => !seen.has(t.fullRef || t.name))];
      });
      if (!append) {
        const matchedCurrent = currentImage
          ? res.tags.find(t => t.fullRef === currentImage.trim() && (t.supportsTargetArch || t.archUnknown))
          : undefined;
        const firstValid = matchedCurrent ?? res.tags.find(t => t.supportsTargetArch || t.archUnknown);
        setSelectedTagRef(firstValid?.fullRef ?? '');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== tagsSeqRef.current) return;
      if (!append) {
        setTagsResult(undefined);
        setTags([]);
        setSelectedTagRef('');
      }
      setTagsError(redactError(err));
    } finally {
      if (mountedRef.current && seq === tagsSeqRef.current) {
        setTagsLoading(false);
        setTagsLoadingMore(false);
      }
    }
  }, [api, cleanProxy, currentImage, oneTimePassword, redactError, targetArch]);

  const selectRepository = useCallback((repo: ImageHubRepoItem) => {
    setSelectedRepo(repo);
    setTagInput('');
    lastTagQueryRef.current = '';
    setTags([]);
    setTagsResult(undefined);
    setTagsPage(1);
    setTagsError('');
    setSelectedTagRef('');
    initialTagsLoadedRef.current = true;
    void fetchTags(repo.repository, '', 1, false);
  }, [fetchTags]);

  const pickInitialRepo = useCallback((items: ImageHubRepoItem[], recommended: ImageHubRepoItem[]) => {
    const pool = items.length ? items : recommended;
    if (!pool.length) return undefined;
    const currentRepo = extractHubRepository(currentImage).toLowerCase();
    if (currentRepo) {
      const exact = pool.find(item => item.repository.toLowerCase() === currentRepo);
      if (exact) return exact;
    }
    return recommended[0] ?? pool[0];
  }, [currentImage]);

  const runSearch = useCallback(async (query: string, isInitial: boolean) => {
    const trimmed = query.trim();
    const seq = ++searchSeqRef.current;
    setActiveRepoQuery(trimmed);
    setRepoLoading(true);
    setRepoError('');
    try {
      const res = await api.call('image.hub.search', {
        query: trimmed,
        projectKind,
        role,
        ...(detectedRuntime ? { detectedRuntime } : {}),
        ...(javaBuildTool ? { javaBuildTool } : {}),
        ...(javaPackaging ? { javaPackaging } : {}),
        page: 1,
        pageSize: HUB_PAGE_SIZE,
        ...(cleanProxy ? { proxy: cleanProxy } : {}),
        ...(oneTimePassword ? { proxyPassword: oneTimePassword } : {}),
      });
      if (!mountedRef.current || seq !== searchSeqRef.current) return;
      const items = res.items.length ? res.items : (trimmed === '' ? res.recommended : []);
      setRepoResult(res);
      setRepoItems(items);
      if (isInitial) {
        const chosen = pickInitialRepo(items, res.recommended);
        if (chosen) selectRepository(chosen);
      } else if (items.length && (!selectedRepo || !items.some(i => i.repository === selectedRepo.repository))) {
        selectRepository(items[0]);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== searchSeqRef.current) return;
      setRepoResult(undefined);
      setRepoError(redactError(err));
      if (isInitial && fallbackRecommended.length) {
        setRepoItems(fallbackRecommended);
        const chosen = pickInitialRepo(fallbackRecommended, fallbackRecommended);
        if (chosen) selectRepository(chosen);
      }
    } finally {
      if (mountedRef.current && seq === searchSeqRef.current) {
        setRepoLoading(false);
      }
    }
  }, [
    api, cleanProxy, detectedRuntime, fallbackRecommended, javaBuildTool, javaPackaging,
    oneTimePassword, pickInitialRepo, projectKind, redactError, role, selectRepository, selectedRepo,
  ]);

  // Trigger initial search once when dialog opens.
  useEffect(() => {
    void runSearch('', true);
  }, []);

  // Debounced tag query when user types into the tag filter box after initial load.
  useEffect(() => {
    if (!selectedRepo || !initialTagsLoadedRef.current) return;
    const trimmed = tagInput.trim();
    if (trimmed === lastTagQueryRef.current) return;
    const timer = window.setTimeout(() => {
      lastTagQueryRef.current = trimmed;
      void fetchTags(selectedRepo.repository, trimmed, 1, false);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [fetchTags, selectedRepo, tagInput]);

  function handleSearchSubmit(event: React.FormEvent) {
    event.preventDefault();
    void runSearch(repoInput, false);
  }

  function handleResetRecommended() {
    setRepoInput('');
    void runSearch('', false);
  }

  function handleTagFilterSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedRepo) return;
    const trimmed = tagInput.trim();
    lastTagQueryRef.current = trimmed;
    void fetchTags(selectedRepo.repository, trimmed, 1, false);
  }

  function handleRetryTags() {
    if (!selectedRepo) return;
    void fetchTags(selectedRepo.repository, tagInput.trim(), 1, false);
  }

  function handleLoadMoreTags() {
    if (!selectedRepo || tagsLoadingMore || !tagsResult?.hasMore) return;
    void fetchTags(selectedRepo.repository, tagInput.trim(), tagsPage + 1, true);
  }

  const visibleTags = useMemo(() => {
    const queryLower = tagInput.trim().toLowerCase();
    return tags.filter(tag => {
      if (onlySupported && isTagIncompatible(tag)) return false;
      if (queryLower && tagsResult?.source === 'fallback') {
        return tag.name.toLowerCase().includes(queryLower) || tag.fullRef.toLowerCase().includes(queryLower);
      }
      return true;
    });
  }, [isTagIncompatible, onlySupported, tagInput, tags, tagsResult?.source]);

  const hiddenIncompatibleCount = useMemo(
    () => (onlySupported ? tags.filter(isTagIncompatible).length : 0),
    [isTagIncompatible, onlySupported, tags],
  );

  const selectedTag = useMemo(
    () => tags.find(t => t.fullRef === selectedTagRef),
    [selectedTagRef, tags],
  );
  const canConfirm = Boolean(selectedTagRef) && !(selectedTag && isTagIncompatible(selectedTag));

  function confirmSelection() {
    if (!canConfirm) return;
    onSelect(selectedTagRef);
  }

  const roleLabel = role === 'builder' ? '构建阶段镜像' : '运行基础镜像';
  const dialogTitle = `从 Docker Hub 选择${roleLabel}`;

  return (
    <dialog
      ref={dialogRef}
      className="rd-w-dialog rd-img-hub-dialog"
      aria-label={dialogTitle}
      onCancel={event => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={event => {
        if (event.target === dialogRef.current) onDismiss();
      }}
    >
      <div className="rd-w-dialog-header">
        <span className="rd-w-glyph"><Globe aria-hidden="true" size={20} /></span>
        <div>
          <h3>{dialogTitle}</h3>
          <p>按当前应用类型与目标架构筛选 Docker Hub 官方或社区镜像；网络受限时自动回退至内置推荐目录。</p>
        </div>
        <Button variant="text" aria-label="关闭镜像选择器" onClick={onDismiss}>
          <X aria-hidden="true" size={18} />
        </Button>
      </div>

      <section className="rd-img-hub-context" aria-label="镜像选择上下文">
        <div className="rd-w-actions">
          <span className="rd-w-chip">来源：{sourceName || '未选择来源'}</span>
          <span className="rd-w-chip">{projectKindLabels[projectKind]}</span>
          <span className="rd-w-chip rd-w-chip--accent">{roleLabel}</span>
          <span className="rd-w-chip rd-w-chip--good">linux/{targetArch}</span>
          <span className="rd-w-subtle">ARM64 绝不回退 x64</span>
        </div>
        <div className="rd-w-subtle">
          {detectedRuntime && <span>识别信息：{detectedRuntime} · </span>}
          <span>网络代理：{proxySummary}</span>
        </div>
      </section>

      <div className="rd-img-hub-layout">
        <section className="rd-img-hub-pane" aria-label="仓库列表">
          <form className="rd-img-hub-search-bar" onSubmit={handleSearchSubmit}>
            <input
              aria-label="搜索 Docker Hub 仓库"
              value={repoInput}
              spellCheck={false}
              placeholder="搜索 Docker Hub 仓库，如 eclipse-temurin、nginx、python、azul/zulu-openjdk-alpine"
              onChange={e => setRepoInput(e.target.value)}
            />
            <Button type="submit" variant="primary" disabled={repoLoading}>
              <Search aria-hidden="true" size={14} />搜索
            </Button>
            <Button disabled={repoLoading} onClick={handleResetRecommended}>
              恢复推荐
            </Button>
          </form>

          {(repoError || repoResult?.warning || repoResult?.source === 'fallback') && (
            <div className="rd-img-hub-notice-row">
              <Notice value={{
                tone: 'error',
                text: repoError || repoResult?.warning || '当前无法连接 Docker Hub，已切换为内置推荐镜像列表。',
              }} />
              <Button disabled={repoLoading} onClick={() => void runSearch(activeRepoQuery, false)}>
                <RefreshCw aria-hidden="true" size={14} />重试查询
              </Button>
            </div>
          )}

          <div className="rd-w-toolbar">
            <strong className="rd-img-hub-pane-title">
              {activeRepoQuery ? `搜索结果：${activeRepoQuery}` : '推荐仓库'}
            </strong>
            <span className="rd-w-subtle">
              {repoLoading ? '正在查询…' : `共 ${repoItems.length} 项`}
            </span>
          </div>

          <div className="rd-img-hub-list" role="listbox" aria-label="Docker Hub 仓库候选">
            {repoLoading && !repoItems.length ? (
              <p className="rd-w-subtle" role="status">正在检索 Docker Hub 仓库…</p>
            ) : repoItems.length ? repoItems.map(item => {
              const selected = selectedRepo?.repository === item.repository;
              return (
                <button
                  key={item.repository}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`rd-img-hub-item${selected ? ' is-selected' : ''}`}
                  onClick={() => selectRepository(item)}
                >
                  <div className="rd-img-hub-item-head">
                    <code>{item.repository}</code>
                    <div className="rd-w-actions">
                      {item.isOfficial && <span className="rd-w-chip rd-w-chip--good">官方</span>}
                      {item.recommended && <span className="rd-w-chip rd-w-chip--accent">适配当前应用</span>}
                    </div>
                  </div>
                  {(item.recommendedReason || item.description) && (
                    <span className="rd-img-hub-item-desc">{item.recommendedReason || item.description}</span>
                  )}
                  <div className="rd-img-hub-meta">
                    <span><Star aria-hidden="true" size={12} /> {formatHubCount(item.starCount)}</span>
                    <span><Download aria-hidden="true" size={12} /> {formatHubCount(item.pullCount)}</span>
                  </div>
                </button>
              );
            }) : (
              <Empty
                title="未找到匹配的 Docker Hub 仓库"
                description="请尝试其他关键词，或点击「恢复推荐」返回适配当前应用的仓库列表。"
              />
            )}
          </div>
        </section>

        <section className="rd-img-hub-pane" aria-label="标签列表">
          <div className="rd-w-toolbar">
            <strong className="rd-img-hub-pane-title">
              <Tag aria-hidden="true" size={14} />{' '}
              {selectedRepo ? <code>{selectedRepo.repository}</code> : '请先在左侧选择仓库'}
            </strong>
            <span className="rd-w-subtle">
              {tagsLoading ? '正在加载标签…' : tagsResult ? `已加载 ${tags.length} / ${Math.max(tagsResult.totalCount, tags.length)} 个` : ''}
            </span>
          </div>

          <form className="rd-img-hub-search-bar" onSubmit={handleTagFilterSubmit}>
            <input
              aria-label="筛选标签"
              value={tagInput}
              spellCheck={false}
              disabled={!selectedRepo}
              placeholder="筛选标签，如 17-jre、alpine、slim"
              onChange={e => setTagInput(e.target.value)}
            />
            <Button type="submit" disabled={!selectedRepo || tagsLoading}>筛选</Button>
          </form>

          <label className="rd-w-check rd-img-hub-filter-check">
            <input
              type="checkbox"
              checked={onlySupported}
              onChange={e => setOnlySupported(e.target.checked)}
            />
            <span>仅显示支持 linux/{targetArch} 的标签</span>
            {hiddenIncompatibleCount > 0 && (
              <small className="rd-w-subtle">（已隐藏 {hiddenIncompatibleCount} 个不兼容标签）</small>
            )}
          </label>

          {(tagsError || tagsResult?.warning || tagsResult?.source === 'fallback') && (
            <div className="rd-img-hub-notice-row">
              <Notice value={{
                tone: 'error',
                text: tagsError || tagsResult?.warning || '当前无法读取 Docker Hub 标签，已切换为内置推荐标签。',
              }} />
              <Button disabled={!selectedRepo || tagsLoading} onClick={handleRetryTags}>
                <RefreshCw aria-hidden="true" size={14} />重试查询
              </Button>
            </div>
          )}

          <div className="rd-img-hub-list" role="listbox" aria-label="镜像标签候选">
            {!selectedRepo ? (
              <Empty title="尚未选择仓库" description="请先在左侧选择推荐或搜索到的 Docker Hub 仓库。" />
            ) : tagsLoading ? (
              <p className="rd-w-subtle" role="status">正在查询 {selectedRepo.repository} 的标签与架构信息…</p>
            ) : visibleTags.length ? visibleTags.map(tag => {
              const incompatible = isTagIncompatible(tag);
              const selected = selectedTagRef === tag.fullRef;
              const linuxPlatforms = tag.platforms.filter(p => p.os === 'linux');
              return (
                <button
                  key={tag.fullRef || tag.name}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={incompatible}
                  className={`rd-img-hub-item rd-img-hub-tag-item${selected ? ' is-selected' : ''}${incompatible ? ' is-disabled' : ''}`}
                  onClick={() => {
                    if (!incompatible) setSelectedTagRef(tag.fullRef);
                  }}
                  onDoubleClick={() => {
                    if (!incompatible) onSelect(tag.fullRef);
                  }}
                >
                  <div className="rd-img-hub-item-head">
                    <code>{tag.name}</code>
                    <div className="rd-w-actions">
                      {incompatible && (
                        <span className="rd-w-chip rd-w-chip--error">
                          <ShieldAlert aria-hidden="true" size={12} />不支持 linux/{targetArch}
                        </span>
                      )}
                      {tag.archUnknown && (
                        <span className="rd-w-chip rd-w-chip--warning">待构建时校验架构</span>
                      )}
                      {linuxPlatforms.map((plat, idx) => {
                        const platText = `${plat.os}/${plat.architecture}${plat.variant ? `/${plat.variant}` : ''}`;
                        const matched = plat.architecture === targetArch;
                        return (
                          <span
                            key={`${platText}-${idx}`}
                            className={`rd-w-chip${matched ? ' rd-w-chip--good' : ''}`}
                          >
                            {platText}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                  <div className="rd-img-hub-meta">
                    <span>{tag.sizeBytes > 0 ? formatBytes(tag.sizeBytes) : (tag.name === 'scratch' || selectedRepo.repository === 'scratch' ? '0 B（空镜像）' : '体积未知')}</span>
                    <span>更新：{tag.lastUpdated ? formatDate(tag.lastUpdated) : '—'}</span>
                    {selected && <span className="rd-img-hub-picked"><Check aria-hidden="true" size={12} /> 已选中</span>}
                  </div>
                </button>
              );
            }) : (
              <Empty
                title={hiddenIncompatibleCount > 0 ? `当前页没有支持 linux/${targetArch} 的标签` : '暂无匹配标签'}
                description={hiddenIncompatibleCount > 0
                  ? `已按架构护栏隐藏 ${hiddenIncompatibleCount} 个不兼容标签（ARM64 绝不回退 x64）。可取消勾选上方筛选查看详情或加载更多标签。`
                  : '请调整标签筛选关键词，或点击「重试查询」重新拉取。'}
              />
            )}

            {tagsResult?.hasMore && (
              <div className="rd-img-hub-load-more">
                <Button disabled={tagsLoadingMore} onClick={handleLoadMoreTags}>
                  {tagsLoadingMore ? '正在加载更多…' : '加载更多标签'}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>

      <footer className="rd-img-hub-footer">
        <div className="rd-img-hub-selection">
          <span className="rd-w-subtle">当前选中：</span>
          {selectedTagRef ? <code>{selectedTagRef}</code> : <span className="rd-w-subtle">尚未选择标签</span>}
        </div>
        <div className="rd-w-actions">
          <Button onClick={onDismiss}>取消</Button>
          <Button variant="primary" disabled={!canConfirm} onClick={confirmSelection}>
            <Check aria-hidden="true" size={15} />确认使用
          </Button>
        </div>
      </footer>
    </dialog>
  );
}
