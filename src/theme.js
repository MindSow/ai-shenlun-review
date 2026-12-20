/**
 * Ant Design 主题（视觉与交互体系统一到这里，不在页面里各写一套颜色/圆角）。
 * 颜色保持原产品语义：主色蓝、成功绿、警告橙、危险红；字号/圆角/间距取 antd 默认节奏。
 */
export const antdTheme = {
  token: {
    colorPrimary: '#1677ff',
    colorInfo: '#1677ff',
    colorSuccess: '#16a34a',
    colorWarning: '#d97706',
    colorError: '#dc2626',
    colorTextBase: '#1f2329',
    colorBgLayout: '#f5f7fa',
    borderRadius: 8,
    borderRadiusLG: 12,
    fontSize: 14,
    fontFamily:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif",
    wireframe: false
  },
  components: {
    Layout: {
      headerBg: '#ffffff',
      headerHeight: 56,
      headerPadding: '0 20px',
      siderBg: '#ffffff',
      bodyBg: '#f5f7fa',
      footerBg: '#f5f7fa'
    },
    Menu: {
      itemBorderRadius: 8,
      itemMarginInline: 8,
      itemMarginBlock: 4,
      itemHeight: 42,
      itemSelectedBg: '#e6f4ff',
      itemSelectedColor: '#1677ff',
      itemHoverBg: '#f5f7fa',
      activeBarBorderWidth: 0,
      iconSize: 16
    },
    Card: {
      headerBg: 'transparent',
      headerFontSize: 15,
      bodyPadding: 20,
      actionsBg: 'transparent'
    },
    Table: {
      headerBg: '#fafafa',
      headerSplitColor: 'transparent',
      rowHoverBg: '#f5f9ff'
    },
    Button: {
      controlHeight: 34,
      borderRadius: 7,
      fontWeight: 500
    },
    Tabs: {
      titleFontSize: 14,
      horizontalItemPadding: '10px 4px',
      cardBg: '#ffffff'
    },
    Modal: {
      borderRadiusLG: 14
    },
    Alert: {
      borderRadiusLG: 10
    }
  }
}
