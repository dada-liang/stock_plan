#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Excel 导入脚本 - 将 Excel 持仓表转换为 data.json

使用方法：
    python excel_to_json.py [Excel文件路径] [输出文件路径]

示例：
    python excel_to_json.py ../投资账户持仓盈亏复核_中文版.xlsx data-from-excel.json
"""

import sys
import json
from datetime import datetime
import os

try:
    import openpyxl
except ImportError:
    print("错误：需要安装 openpyxl 库")
    print("请运行：pip install openpyxl")
    sys.exit(1)


def parse_excel(excel_path):
    """解析 Excel 文件"""
    wb = openpyxl.load_workbook(excel_path, data_only=True)
    ws = wb.active

    # 读取持仓数据（假设从第2行开始，第1行是表头）
    holdings = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        if not row[0]:  # 空行跳过
            continue

        # 假设列顺序：平台、股票代码、中文名、数量、均价、市值、成本
        platform = str(row[0]).strip() if row[0] else None
        ticker = str(row[1]).strip() if row[1] else None
        name_cn = str(row[2]).strip() if row[2] else None
        qty = float(row[3]) if row[3] else 0
        avg_cost = float(row[4]) if row[4] else 0
        market_u = float(row[5]) if row[5] else 0
        cost_u = float(row[6]) if row[6] else 0

        if not platform or not ticker:
            continue

        holdings.append({
            'platform': platform,
            'ticker': ticker,
            'name_cn': name_cn,
            'qty': qty,
            'avg_cost': avg_cost,
            'market_u': market_u,
            'cost_u': cost_u,
        })

    return holdings


def generate_data_json(holdings, output_path):
    """生成 data.json"""
    now = datetime.now().isoformat()

    # 为每个持仓生成一笔买入交易（简化版）
    trades = []
    ticker_meta = {}

    for i, h in enumerate(holdings):
        trade_id = f"trade_excel_{i+1:04d}"
        trade = {
            "id": trade_id,
            "datetime": now,
            "platform": h['platform'],
            "ticker": h['ticker'],
            "side": "buy",
            "qty": h['qty'],
            "price": h['avg_cost'],
            "amount_u": h['cost_u'],
            "fee_u": 0,
            "note": f"从 Excel 导入（持仓均价 {h['avg_cost']:.2f}）"
        }
        trades.append(trade)

        # 添加股票元数据
        if h['ticker'] not in ticker_meta:
            ticker_meta[h['ticker']] = {
                "name_cn": h['name_cn'] or h['ticker'],
                "industry": "未分类",
                "logo": ""
            }

    # 构建完整 data.json
    data = {
        "schema_version": 1,
        "meta": {
            "created_at": now,
            "updated_at": now,
            "device_id": "excel-import",
            "app_version": "0.2.0"
        },
        "settings": {
            "principal_cny": 11000,  # 默认值，需手动修改
            "usdt_cny_rate": 6.78,
            "rate_auto_refresh": False,
            "platforms": [
                {"id": "BN", "name": "Binance", "fee_buy": 0.001, "fee_sell": 0.001, "color": "#1F3864"},
                {"id": "BIT", "name": "Bitget", "fee_buy": 0.001, "fee_sell": 0.001, "color": "#C55A11"}
            ],
            "display": {
                "currency_default": "USD",
                "privacy_mode": False,
                "dark_mode": False,
                "decimal_u": 2,
                "decimal_cny": 2
            },
            "finnhub_api_key": "",
            "sync": {
                "enabled": False,
                "github_pat": "",
                "gist_id": "",
                "encryption_enabled": True
            }
        },
        "trades": trades,
        "cash": [
            {"platform": "BN", "amount_u": 0, "updated_at": now, "note": "需手动填写"},
            {"platform": "BIT", "amount_u": 0, "updated_at": now, "note": "需手动填写"}
        ],
        "manual_prices": [],
        "ticker_meta": ticker_meta,
        "price_cache": {},
        "snapshots_recent": []
    }

    # 写入文件
    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    print(f"✅ 成功导出：{output_path}")
    print(f"📊 共导入 {len(trades)} 笔交易")
    print("\n⚠️ 注意：")
    print("  1. 请手动编辑 settings.principal_cny（初始本金）")
    print("  2. 请手动编辑 cash 数组（各平台现金余额）")
    print("  3. 如果 Excel 有已卖出记录，需手动添加卖出交易")


def main():
    if len(sys.argv) < 2:
        print("用法：python excel_to_json.py <Excel文件路径> [输出文件路径]")
        print("示例：python excel_to_json.py ../投资账户持仓盈亏复核_中文版.xlsx data-from-excel.json")
        sys.exit(1)

    excel_path = sys.argv[1]
    output_path = sys.argv[2] if len(sys.argv) > 2 else 'data-from-excel.json'

    if not os.path.exists(excel_path):
        print(f"❌ 文件不存在：{excel_path}")
        sys.exit(1)

    print(f"📂 读取 Excel: {excel_path}")
    holdings = parse_excel(excel_path)

    if not holdings:
        print("❌ 未找到持仓数据")
        sys.exit(1)

    print(f"📋 解析到 {len(holdings)} 个持仓")
    generate_data_json(holdings, output_path)


if __name__ == '__main__':
    main()
