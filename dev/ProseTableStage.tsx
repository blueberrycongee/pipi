import { mount, signal, Text, View } from "nsh";
import { ProseBlock, proseRows, renderVeiledInlines } from "../views/Prose";

const USER_PERF_TABLE = [
  "| M | Strategy | Params | CAGR | Daily SR | Hourly SR | MaxDD | AnnTO |",
  "| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
  "| **11** | `funding_carry_voladj_v3` | 3 | **38.92%** | **1.53** | 1.62 | -26.42% | 73.6 |",
  "| **12** | `cs_idio_momentum_v1` | 4 | **51.77%** | **1.72** | 1.95 | -21.38% | 106.1 |",
  "| **13** | `cs_efficiency_whale_v1` | 3 | **38.07%** | **1.49** | 1.61 | **-18.75%** | 83.3 |",
  "| **14** | `multi_alpha_orthog_v1` | 4 | **65.00%** | **2.13** | 2.29 | -20.54% | 90.8 |",
].join("\n");

const FORCED_WRAP_TABLE = [
  "| M | Strategy | 说明 | 状态 |",
  "| ---: | :--- | :--- | :--- |",
  "| **11** | `very_long_funding_carry_voladj_strategy_identifier_v3` | 支持中英文混排的长段落说明，超过列宽上限后应自然换行，同时不把短数字列撑宽。 | 已验证 |",
  "| **12** | `cs_idio_momentum_v1` (legacy) | 短说明 | 待复核 |",
].join("\n");

const WIDE_PNL_TABLE = [
  "| M | Strategy | BTC Beta | Alpha t-stat | Long PnL | Short PnL | Price PnL | Funding PnL | Cost PnL |",
  "| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  "| **11** | `funding_carry_voladj_v3` | +0.04 | +2.74 | +25,764.5 | **+1,681.9** | +15,128.6 | +12,317.9 | -5,850.0 |",
  "| **12** | `cs_idio_momentum_v1` | -0.02 | +3.27 | +45,665.6 | -3,446.9 | +41,723.1 | +495.7 | -9,170.2 |",
].join("\n");

const narrowProbe = signal<{ lines: string[]; attachments: number } | undefined>(undefined);

function App() {
  const perfRows = proseRows({ id: "table-stage-perf", text: USER_PERF_TABLE, streaming: false });
  const wrapRows = proseRows({ id: "table-stage-wrap", text: FORCED_WRAP_TABLE, streaming: false });
  const pnlRows = proseRows({ id: "table-stage-pnl", text: WIDE_PNL_TABLE, streaming: false });

  return (
    <View class="flex-1 bg-background p-6 gap-5">
      <View class="gap-1.5" style={{ width: 760 }}>
        <Text class="text-sm font-semibold text-foreground">2. Wave 3 (M = 11..14) Train 绩效总表</Text>
        <View testID="perf-table">
          {perfRows.map((row) => (
            <ProseBlock row={row} />
          ))}
        </View>
      </View>

      <View class="gap-1.5" style={{ width: 760 }}>
        <Text class="text-sm font-semibold text-foreground">超长标识符折行 + 中英文混排</Text>
        <View testID="wrap-table">
          {wrapRows.map((row) => (
            <ProseBlock row={row} />
          ))}
        </View>
      </View>

      <View class="gap-1.5" style={{ width: 760 }}>
        <Text class="text-sm font-semibold text-foreground">归因、Beta/Alpha 与 PnL 拆解</Text>
        <View testID="pnl-table">
          {pnlRows.map((row) => (
            <ProseBlock row={row} />
          ))}
        </View>
      </View>

      <View style={{ width: 72 }}>
        <Text
          class="text-sm leading-5"
          onTextLayout={(e) => {
            const lines = e.lines.map((l) => l.text);
            const attachments = lines.join("").split("").filter((c) => c === "\uFFFC").length;
            narrowProbe.set({ lines, attachments });
          }}
        >
          {renderVeiledInlines([{ type: "code", code: "funding_carry_voladj_v3" }], [], "fg", false, "sm", true)}
        </Text>
      </View>
      <Text testID="narrow-probe">{JSON.stringify(narrowProbe() ?? null)}</Text>
    </View>
  );
}

mount(App);
