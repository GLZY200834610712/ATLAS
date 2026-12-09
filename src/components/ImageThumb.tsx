import {
  Bug,
  Crop,
  ImageOff,
  LoaderCircle,
  RotateCcw,
  RotateCw,
  ScanSearch,
  Trash2,
  ZoomIn,
} from 'lucide-react';
import type { SourceImage } from '@shared/types';
import { mediaUrl } from '../lib/format';
import { chipToneClass, orientationChip } from '../lib/v14';

export function ImageThumb({
  image,
  index,
  pageEditable = true,
  showRemove = true,
  showOrientation = false,
  onPage,
  onRegions,
  onRemove,
  onPreview,
  onRotate,
  rotating,
  onAutoOrient,
  orienting,
  onDebug,
  debugging,
  processingState,
}: {
  image: SourceImage;
  index: number;
  pageEditable?: boolean;
  showRemove?: boolean;
  /** 显示方向状态 chip（「原图」页开启，新建笔记的预览列表保持简洁） */
  showOrientation?: boolean;
  onPage?: (page: number | null) => void;
  onRegions: () => void;
  onRemove?: () => void;
  onPreview?: () => void;
  /** v1.4：手动旋转标准图（顺时针 delta 度），由主进程同步坐标与截图 */
  onRotate?: (delta: 90 | 180 | 270) => void;
  /** 正在执行的旋转角度，用于按钮禁用/转圈 */
  rotating?: 90 | 180 | 270 | null;
  /** v1.4：对这张图片重新做方向检测 */
  onAutoOrient?: () => void;
  orienting?: boolean;
  /** v1.4：打开题目定位校验图 */
  onDebug?: () => void;
  debugging?: boolean;
  /**
   * v1.5.1：这张图当前是否正在被识别（由任务状态 activeImageIds 驱动，
   * 解决“image.status 写入磁盘但渲染层没刷新，原图页看不到加载图标”的问题）。
   */
  processingState?: 'recognizing' | 'waiting' | null;
}) {
  const busy =
    Boolean(processingState) ||
    image.status === 'processing' ||
    Boolean(rotating || orienting || debugging);
  const orientation = orientationChip(image);
  const showOrientationRow =
    showOrientation || Boolean(onRotate || onAutoOrient || onDebug);
  return (
    <div className={`thumb-card${busy ? ' is-busy' : ''}${processingState ? ' is-recognizing' : ''}`}>
      <button className="thumb-card__media" onClick={() => (onPreview ? onPreview() : onRegions())} title="点击查看原图并框选">
        <img src={mediaUrl(image.thumbRelPath || image.relPath)} alt={image.fileName} draggable={false} />
        <span className="thumb-card__index">{index + 1}</span>
        {image.regions.length > 0 && (
          <span className="thumb-card__regions">
            {image.regions.slice(0, 40).map((region, regionIndex) => (
              <span
                key={region.id}
                className="region-outline"
                style={{
                  left: `${region.x * 100}%`,
                  top: `${region.y * 100}%`,
                  width: `${region.w * 100}%`,
                  height: `${region.h * 100}%`,
                }}
              >
                <em>{regionIndex + 1}</em>
              </span>
            ))}
          </span>
        )}
        {image.markings?.length > 0 && (
          <span className="thumb-card__regions">
            {image.markings.slice(0, 40).map((marking) => (
              <span
                key={marking.id}
                className="thumb-marking"
                style={{
                  left: `${marking.x1 * 100}%`,
                  top: `${marking.y * 100}%`,
                  width: `${(marking.x2 - marking.x1) * 100}%`,
                }}
              />
            ))}
          </span>
        )}
        {(image.regions.length > 40 || image.markings.length > 40) && (
          <span className="thumb-card__counts">
            {image.regions.length > 40 ? `框 ${image.regions.length}` : ''}
            {image.regions.length > 40 && image.markings.length > 40 ? ' · ' : ''}
            {image.markings.length > 40 ? `划线 ${image.markings.length}` : ''}
          </span>
        )}
        <span className="thumb-card__hover">
          <ZoomIn />
        </span>
        {busy && (
          <span className="thumb-card__busy">
            <LoaderCircle className="spinner" />
            {processingState && (
              <em className="thumb-card__busy-label">
                {processingState === 'waiting' ? '限流等待' : '识别中'}
              </em>
            )}
          </span>
        )}
      </button>
      {showOrientationRow && (
        <div className="v14-thumb-orient">
          {showOrientation && (
            <span
              className={`chip ${chipToneClass(orientation.tone)} v14-thumb-orient__chip`}
              title={orientation.title}
            >
              {orientation.label}
            </span>
          )}
          <div className="v14-thumb-orient__actions">
            {onRotate && (
              <>
                <button
                  className="icon-btn"
                  title="向左旋转 90°（原图保留）"
                  aria-label="向左旋转 90 度"
                  disabled={busy}
                  onClick={() => onRotate(270)}
                >
                  {rotating === 270 ? <LoaderCircle className="spinner" /> : <RotateCcw />}
                </button>
                <button
                  className="icon-btn"
                  title="向右旋转 90°（原图保留）"
                  aria-label="向右旋转 90 度"
                  disabled={busy}
                  onClick={() => onRotate(90)}
                >
                  {rotating === 90 ? <LoaderCircle className="spinner" /> : <RotateCw />}
                </button>
                <button
                  className="icon-btn"
                  title="旋转 180°（原图保留）"
                  aria-label="旋转 180 度"
                  disabled={busy}
                  onClick={() => onRotate(180)}
                >
                  {rotating === 180 ? (
                    <LoaderCircle className="spinner" />
                  ) : (
                    <span className="v14-rotate-180">
                      <RotateCw />
                      <em>180</em>
                    </span>
                  )}
                </button>
              </>
            )}
            {onAutoOrient && (
              <button
                className="icon-btn"
                title="重新判断这张图片的方向（会重新检测，可能产生一次模型调用费用）"
                aria-label="重新判断方向"
                disabled={busy}
                onClick={onAutoOrient}
              >
                {orienting ? <LoaderCircle className="spinner" /> : <ScanSearch />}
              </button>
            )}
            {onDebug && image.status === 'done' && (
              <button
                className="icon-btn"
                title="查看题目定位校验图（题目边界 / 截图状态）"
                aria-label="查看题目定位校验图"
                disabled={busy}
                onClick={onDebug}
              >
                {debugging ? <LoaderCircle className="spinner" /> : <Bug />}
              </button>
            )}
          </div>
        </div>
      )}
      <div className="thumb-card__bar">
        {pageEditable ? (
          <label className="page-input" title="印刷页码（发送给模型时作为页码提示）">
            <span>P.</span>
            <input
              type="number"
              min={1}
              max={5000}
              value={image.page ?? ''}
              placeholder="页码"
              onChange={(event) => {
                const value = event.target.value;
                onPage?.(value ? Number(value) : null);
              }}
            />
          </label>
        ) : (
          <span className="chip">{image.page ? `第 ${image.page} 页` : '页码未知'}</span>
        )}
        <button className="icon-btn" title="框选区域" onClick={onRegions}>
          <Crop />
        </button>
        {showRemove && onRemove && (
          <button className="icon-btn is-danger" title="移除图片" onClick={onRemove}>
            <Trash2 />
          </button>
        )}
      </div>
      {image.error && (
        <div className="thumb-card__error" title={image.error}>
          <ImageOff />
          {image.error}
        </div>
      )}
    </div>
  );
}
