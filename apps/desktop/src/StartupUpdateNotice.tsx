import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { UpdateCheck } from './updater-controller';

type StartupUpdateNoticeProps = {
  release: UpdateCheck;
  onDismiss: () => void;
  onUpdate: () => void;
};

/** 关闭和稍后共用会话内的版本抑制，高版本仍可提醒。 */
export default function StartupUpdateNotice({ release, onDismiss, onUpdate }: StartupUpdateNoticeProps) {
  return <aside className="startup-update-notice" aria-label="版本提醒">
    <strong role="status">发现新版本 <span>v{release.version}</span></strong>
    <Button type="button" size="icon-sm" variant="ghost" aria-label="关闭版本提醒" onClick={onDismiss}>
      <X aria-hidden="true" />
    </Button>
    <div>
      <Button type="button" size="sm" onClick={onUpdate}>查看更新</Button>
      <Button type="button" size="sm" variant="outline" onClick={onDismiss}>稍后</Button>
    </div>
  </aside>;
}
