/**
 * HomePage.tsx —— 万象首页（围绕定象坊 × 通文册生态闭环构建）
 */
import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router-dom';

import markUrl from '@/assets/brand/wanxiang-mark.png';
import { MainSiteNav } from '@/components/home/MainSiteNav';
import { GuidedWalkthrough } from '@/components/home/ecosystem/GuidedWalkthrough';
import { HeroDynamicalStage } from '@/components/home/ecosystem/HeroDynamicalStage';
import { LivingCompareSection } from '@/components/home/ecosystem/LivingCompareSection';
import { WorkshopLabsSection } from '@/components/home/ecosystem/WorkshopLabsSection';
import { prefetchCommonRoutes } from '@/components/navigation/routePrefetch';
import './HomeRedesign.css';

const HOME_SCROLL_KEY = 'xiangsheng.home.scrollY';

function HomeQuickActions() {
  return (
    <div className="hero-quick-actions" role="group" aria-label="快捷入口">
      <Link className="btn btn--primary hero-quick-btn" to="/workshop">
        <span>去搭建积木</span>
        <span className="hero-quick-btn__arrow" aria-hidden="true">↗</span>
      </Link>
      <Link className="btn hero-quick-btn hero-quick-btn--secondary" to="/living">
        <span>去测试课件</span>
        <span className="hero-quick-btn__arrow" aria-hidden="true">↗</span>
      </Link>
    </div>
  );
}

export function HomePage(): JSX.Element {
  const location = useLocation();
  const navigationType = useNavigationType();
  const [exportGuideOpen, setExportGuideOpen] = useState(false);

  useEffect(() => {
    if (!exportGuideOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExportGuideOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exportGuideOpen]);

  useEffect(() => {
    prefetchCommonRoutes();
  }, []);

  useLayoutEffect(() => {
    const navState = location.state as { restoreScroll?: boolean } | null;
    const shouldRestore = navigationType === 'POP' || navState?.restoreScroll === true;
    let savedY = 0;
    if (shouldRestore) {
      try {
        const raw = Number(window.sessionStorage.getItem(HOME_SCROLL_KEY));
        if (Number.isFinite(raw) && raw > 0) savedY = raw;
      } catch {
        /* ignore storage failures */
      }
    }
    const raf = window.requestAnimationFrame(() => {
      window.scrollTo({ top: savedY, left: 0, behavior: 'auto' });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      try {
        window.sessionStorage.setItem(HOME_SCROLL_KEY, String(window.scrollY));
      } catch {
        /* ignore storage failures */
      }
    };
  }, [location.state, navigationType]);

  return (
    <MainSiteNav current="home">{() => (
      <div className="wx-home">
        <main id="top">
          {/* 1. HERO：「一式定象，万象皆通」建筑高对比 Slogan + 波动场×相轨演化自动舞台 */}
          <HeroDynamicalStage actions={<HomeQuickActions />}/>

          {/* 2. §01 新人引导式动态剧场 */}
          <GuidedWalkthrough />

          {/* 3. §02 定象坊精选 3 个真交互例子 */}
          <WorkshopLabsSection />

          {/* 4. §03 通文册 Before/After 可拖拽卷帘 */}
          <LivingCompareSection />

          {/* 5. 课堂上不出错的三个保证 + 收尾行动区 */}
          <section className="section section--trust" aria-labelledby="trust-section-title">
            <div className="container">
              <header className="trust-head">
                <h2 id="trust-section-title">不是演出来的动画，是算出来的课堂</h2>
                <p>在 AI 容易「一本正经胡说」的时代，万象把每一次推演都做回可算、可核、可带走的教具。</p>
              </header>

              <div className="principles-grid">
                <article className="principle-card principle-card--blue">
                  <div className="principle-card__icon" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                      <path d="M3 16.5C6.5 16.5 7.5 6.5 12 6.5C16.5 6.5 17 15.5 23 11.5" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
                      <circle cx="12" cy="6.5" r="2.4" fill="currentColor" />
                      <line x1="3.5" y1="21.5" x2="22.5" y2="21.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.38" />
                      <line x1="3.5" y1="21.5" x2="14.5" y2="21.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      <circle cx="15.5" cy="21.5" r="2.6" fill="#fffdf8" stroke="currentColor" strokeWidth="2" />
                    </svg>
                  </div>
                  <h3>每个数字都是现算的</h3>
                  <p>拖动参数，曲线和读数都会实时重新计算，不是预先录好的动画，课堂上怎么调都能当场算出来。</p>
                  <a className="principle-card__link" href="#workshop">
                    <span>试一试</span>
                    <span className="principle-card__arrow" aria-hidden="true">→</span>
                  </a>
                </article>

                <article className="principle-card principle-card--teal">
                  <div className="principle-card__icon" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                      <rect x="2.5" y="4.5" width="9.5" height="17" rx="2.2" stroke="currentColor" strokeWidth="1.9" opacity="0.55" />
                      <line x1="5" y1="9" x2="9.5" y2="9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
                      <line x1="5" y1="12.5" x2="9" y2="12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
                      <rect x="14" y="4.5" width="9.5" height="17" rx="2.2" fill="currentColor" fillOpacity="0.1" stroke="currentColor" strokeWidth="1.9" />
                      <path d="M16.2 14.5L18.2 12L20 13.5L21.6 10.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                      <circle cx="21.6" cy="10.5" r="1.4" fill="currentColor" />
                    </svg>
                  </div>
                  <h3>原稿始终可以对照</h3>
                  <p>随时和原 PPT 并排检查，识别不确定的地方会明确标出来，绝不会自作主张替你补全内容。</p>
                  <a className="principle-card__link" href="#living">
                    <span>看原稿对照示例</span>
                    <span className="principle-card__arrow" aria-hidden="true">→</span>
                  </a>
                </article>

                <article className="principle-card principle-card--red">
                  <div className="principle-card__icon" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                      <path d="M6 3.5H15L20 8.5V21C20 21.8 19.3 22.5 18.5 22.5H6C5.2 22.5 4.5 21.8 4.5 21V5C4.5 4.2 5.2 3.5 6 3.5Z" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
                      <path d="M14.5 3.5V8.5H19.5" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" opacity="0.65" />
                      <path d="M13 11.2L9.8 15.8H12.5L11.6 19.6L15.4 14.6H12.6L13 11.2Z" fill="currentColor" />
                    </svg>
                  </div>
                  <h3>断网也能照常上课</h3>
                  <p>一键导出单个文件，U 盘拷走就能直接放映；在线分享链接可随时撤回，不会带出你的隐私信息。</p>
                  <button
                    type="button"
                    className="principle-card__link"
                    onClick={() => setExportGuideOpen(true)}
                  >
                    <span>了解导出方式</span>
                    <span className="principle-card__arrow" aria-hidden="true">→</span>
                  </button>
                </article>
              </div>

              <div className="trust-cta">
                <p className="trust-cta__lead">现在就上传一份课件试试</p>
                <div className="trust-cta__actions">
                  <Link className="btn btn--primary trust-cta__primary" to="/living">
                    <span>上传课件试试</span>
                    <span aria-hidden="true">↗</span>
                  </Link>
                  <Link className="btn trust-cta__secondary" to="/plaza">
                    看示例课件
                  </Link>
                </div>
              </div>
            </div>
          </section>

          {exportGuideOpen && (
            <div
              className="trust-modal-backdrop"
              role="presentation"
              onClick={() => setExportGuideOpen(false)}
            >
              <div
                className="trust-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="export-guide-title"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="trust-modal__head">
                  <h3 id="export-guide-title">离线导出与课堂分享方式</h3>
                  <button
                    type="button"
                    className="trust-modal__close"
                    aria-label="关闭说明"
                    onClick={() => setExportGuideOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <ul className="trust-modal__list">
                  <li>
                    <strong>单个离线课件（.html）</strong>
                    <p>把当前通文册与全部可交互图表打包成一个网页文件，教室电脑断网也能双击打开直接放映，所有滑杆和演示都照常工作。</p>
                  </li>
                  <li>
                    <strong>可再编辑工程备份（.xsproj）</strong>
                    <p>随时导出备份到 U 盘或网盘，换一台电脑重新导入就能接着修改页面和实验。</p>
                  </li>
                  <li>
                    <strong>可控的在线分享链接</strong>
                    <p>发给学生课后复习的链接可以随时一键撤回，导出与分享时不会包含你的账号隐私和电脑目录信息。</p>
                  </li>
                </ul>
                <div className="trust-modal__foot">
                  <Link className="btn btn--primary btn--sm" to="/living" onClick={() => setExportGuideOpen(false)}>
                    去通文册体验导出 ↗
                  </Link>
                  <button type="button" className="btn btn--sm" onClick={() => setExportGuideOpen(false)}>
                    知道了
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>

        <footer className="site-foot">
          <div className="container site-foot__inner">
            <div className="site-foot__brand">
              <img className="site-foot__mark" src={markUrl} width={22} height={22} alt="" />
              <span><strong>万象 WANXIANG</strong> · 定象坊 × 通文册 · 纸 / 墨 / 真计算内核</span>
            </div>
            <nav className="site-foot__links" aria-label="页脚导航">
              <Link to="/workshop">定象坊</Link>
              <Link to="/living">通文册</Link>
              <Link to="/space">个人主页</Link>
              <a href="#top">返回顶部 ↑</a>
            </nav>
          </div>
        </footer>
      </div>
    )}</MainSiteNav>
  );
}

export default HomePage;
