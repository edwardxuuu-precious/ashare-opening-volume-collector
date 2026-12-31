import { SiteLink } from './site-router';
import './stock-navigation.css';
export type SiteSection = 'sectors' | 'video-space' | 'manual' | 'screening' | 'opening';
export function StockNavigation({active}:{active?:SiteSection}) {
  const items: { section: SiteSection; href: string; label: string }[] = [
    { section: 'sectors', href: '/', label: '板块总览' },
    { section: 'video-space', href: '/golden/video-space', label: '空间看图' },
    { section: 'manual', href: '/golden/manual', label: '手工画线' },
    { section: 'screening', href: '/chips', label: '每日选股' },
    { section: 'opening', href: '/opening', label: '开盘量查询' },
  ];
  return <nav className="stock-feature-nav" aria-label="主要功能">{items.map(item=><SiteLink key={item.section} href={item.href} aria-current={active===item.section?'page':undefined}>{item.label}</SiteLink>)}</nav>;
}
