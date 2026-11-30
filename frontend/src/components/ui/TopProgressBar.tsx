import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import NProgress from 'nprogress';
import 'nprogress/nprogress.css';

NProgress.configure({ showSpinner: false, minimum: 0.1 });

export default function TopProgressBar() {
  const location = useLocation();

  useEffect(() => {
    NProgress.start();
    const timeout = setTimeout(() => {
      NProgress.done();
    }, 500); // Simulate page load time, mostly it just flashes to show navigation

    return () => {
      clearTimeout(timeout);
      NProgress.done();
    };
  }, [location.pathname, location.search]);

  // The NProgress overrides used to be a runtime <style> element. The
  // Content-Security-Policy blocks inline style blocks, so they live in
  // index.css now (see ZAP_MITIGATION_PLAN.md sec. 2).
  return null;
}
