import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  integrations: [
    starlight({
      title: 'OctaP SDK',
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        vi: { label: 'Tiếng Việt', lang: 'vi' },
      },
      description: 'Add OctaP loyalty points and vouchers to a merchant backend and website.',
      favicon: '/favicon.svg',
      logo: {
        light: './src/assets/logo_light.png',
        dark: './src/assets/logo_dark.png',
        alt: 'OctaP',
        replacesTitle: false,
      },
      customCss: ['./src/styles/octap.css'],
      head: [
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' } },
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: true } },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Google+Sans:wght@400;500;600;700&display=swap',
          },
        },
      ],
      expressiveCode: {
        themes: ['github-light', 'github-dark'],
        styleOverrides: {
          borderRadius: '0.5rem',
          codeFontSize: '0.8125rem',
          frames: { frameBoxShadowCssValue: 'none' },
        },
      },
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 3 },
      lastUpdated: false,
      pagination: true,
      sidebar: [
        {
          label: 'Get started',
          translations: { vi: 'Bắt đầu' },
          items: [
            { label: 'Overview', translations: { vi: 'Tổng quan' }, slug: 'index' },
            { label: 'Installation', translations: { vi: 'Cài đặt' }, slug: 'get-started/installation' },
            {
              label: 'Backend quickstart',
              translations: { vi: 'Bắt đầu nhanh cho backend' },
              slug: 'get-started/backend-quickstart',
            },
            {
              label: 'Frontend quickstart',
              translations: { vi: 'Bắt đầu nhanh cho frontend' },
              slug: 'get-started/frontend-quickstart',
            },
            { label: 'Run it locally', translations: { vi: 'Chạy thử trên máy' }, slug: 'get-started/run-locally' },
          ],
        },
        {
          label: 'Console guide',
          translations: { vi: 'Hướng dẫn dùng console' },
          items: [
            {
              label: 'The console at a glance',
              translations: { vi: 'Tổng quan console' },
              slug: 'console/overview',
            },
            {
              label: 'Set up your business',
              translations: { vi: 'Thiết lập doanh nghiệp' },
              slug: 'console/set-up-your-business',
            },
            {
              label: 'Program and budget',
              translations: { vi: 'Chương trình và ngân sách' },
              slug: 'console/program-and-budget',
            },
            {
              label: 'Members',
              translations: { vi: 'Thành viên' },
              slug: 'console/members',
            },
            {
              label: 'Transactions and proof',
              translations: { vi: 'Giao dịch và bằng chứng' },
              slug: 'console/transactions-and-proof',
            },
            {
              label: 'Vouchers',
              translations: { vi: 'Voucher' },
              slug: 'console/vouchers',
            },
            {
              label: 'Campaigns',
              translations: { vi: 'Campaign' },
              slug: 'console/campaigns',
            },
            {
              label: 'Connect your systems',
              translations: { vi: 'Kết nối hệ thống' },
              slug: 'console/connect-your-systems',
            },
            {
              label: 'Team and security',
              translations: { vi: 'Nhóm và bảo mật' },
              slug: 'console/team-and-security',
            },
            {
              label: 'Records and audit',
              translations: { vi: 'Hồ sơ và kiểm toán' },
              slug: 'console/records-and-audit',
            },
            {
              label: 'Plan and billing',
              translations: { vi: 'Gói và thanh toán' },
              slug: 'console/billing',
            },
            {
              label: 'Troubleshooting',
              translations: { vi: 'Xử lý sự cố' },
              slug: 'console/troubleshooting',
            },
            {
              label: 'Use OctaP with Claude',
              translations: { vi: 'Dùng OctaP với Claude' },
              slug: 'business/use-octap-with-claude',
            },
            {
              label: 'Use the console Assistant',
              translations: { vi: 'Dùng Assistant trong console' },
              slug: 'business/use-the-console-assistant',
            },
          ],
        },
        {
          label: 'Concepts',
          translations: { vi: 'Khái niệm' },
          items: [
            {
              label: 'How OctaP works',
              translations: { vi: 'Cách OctaP hoạt động' },
              slug: 'concepts/how-octap-works',
            },
            {
              label: 'API keys and scopes',
              translations: { vi: 'API key và quyền truy cập' },
              slug: 'concepts/api-keys-and-scopes',
            },
            { label: 'Points lifecycle', translations: { vi: 'Vòng đời điểm' }, slug: 'concepts/points-lifecycle' },
            { label: 'Issuance budget', translations: { vi: 'Ngân sách phát hành' }, slug: 'concepts/issuance-budget' },
            {
              label: 'Idempotency and recovery',
              translations: { vi: 'Idempotency và khôi phục' },
              slug: 'concepts/idempotency-and-recovery',
            },
          ],
        },
        {
          label: 'Guides',
          translations: { vi: 'Hướng dẫn' },
          items: [
            {
              label: 'Verify a customer',
              translations: { vi: 'Xác minh khách hàng' },
              slug: 'guides/verify-a-customer',
            },
            {
              label: 'Earn and reverse points',
              translations: { vi: 'Tích điểm và hoàn điểm' },
              slug: 'guides/earn-and-reverse-points',
            },
            {
              label: 'Claim a paid voucher',
              translations: { vi: 'Nhận voucher trả phí' },
              slug: 'guides/claim-a-paid-voucher',
            },
            {
              label: 'Redeem points at checkout',
              translations: { vi: 'Đổi điểm khi thanh toán' },
              slug: 'guides/redeem-points-at-checkout',
            },
            { label: 'Manage vouchers', translations: { vi: 'Quản lý voucher' }, slug: 'guides/manage-vouchers' },
            { label: 'Receive webhooks', translations: { vi: 'Nhận webhook' }, slug: 'guides/receive-webhooks' },
            {
              label: 'Verify a sealed day',
              translations: { vi: 'Kiểm tra một ngày đã niêm phong' },
              slug: 'guides/verify-a-sealed-day',
            },
          ],
        },
        {
          label: 'AI assistants (MCP)',
          translations: { vi: 'Trợ lý AI (MCP)' },
          items: [
            {
              label: 'Connect an MCP host',
              translations: { vi: 'Kết nối MCP host' },
              slug: 'mcp/connect-an-mcp-host',
            },
            {
              label: 'Tools and prompts',
              translations: { vi: 'Tool và prompt' },
              slug: 'mcp/tools-and-prompts',
            },
          ],
        },
        {
          label: 'Node SDK reference',
          translations: { vi: 'Tham chiếu Node SDK' },
          items: [
            { label: 'Client', translations: { vi: 'Client' }, slug: 'reference/node/client' },
            {
              label: 'Identity and credits',
              translations: { vi: 'Định danh và điểm' },
              slug: 'reference/node/credits',
            },
            { label: 'Vouchers', translations: { vi: 'Voucher' }, slug: 'reference/node/vouchers' },
            { label: 'Webhooks', translations: { vi: 'Webhook' }, slug: 'reference/node/webhooks' },
            { label: 'Errors', translations: { vi: 'Lỗi' }, slug: 'reference/node/errors' },
          ],
        },
        {
          label: 'Browser SDK reference',
          translations: { vi: 'Tham chiếu Browser SDK' },
          items: [
            { label: 'OctapAuth', translations: { vi: 'OctapAuth' }, slug: 'reference/browser/octap-auth' },
            { label: 'Errors', translations: { vi: 'Lỗi' }, slug: 'reference/browser/errors' },
          ],
        },
        {
          label: 'Shared reference',
          translations: { vi: 'Tham chiếu chung' },
          items: [
            { label: 'Webhook events', translations: { vi: 'Sự kiện webhook' }, slug: 'reference/webhook-events' },
            { label: 'Status values', translations: { vi: 'Giá trị trạng thái' }, slug: 'reference/status-values' },
          ],
        },
      ],
    }),
  ],
});
