import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { mediaUrl } from '../lib/format';

export function ImagePreview({
  src,
  caption,
  onClose,
}: {
  src: string;
  caption?: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [onClose]);

  return createPortal(
    <div className="overlay" style={{ zIndex: 75 }} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="image-preview">
        <img src={mediaUrl(src)} alt={caption || '原图'} draggable={false} />
        {caption && <div className="image-preview__caption">{caption}</div>}
        <button className="image-preview__close" onClick={onClose} aria-label="关闭">
          <X />
        </button>
      </div>
    </div>,
    document.body,
  );
}
