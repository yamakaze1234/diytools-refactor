using System.Text.Json;

namespace DoudianLab;

// 图位从 1 起，规格组内索引从 0 起。必须先检查全量，局部换图只取原来的行。
internal static class SpecImageOrder
{
    public static string Validate(JsonElement input, JsonElement group, JsonElement dom,
        IReadOnlyList<JsonElement> skus, IReadOnlyList<JsonElement> operations, int detailCount)
    {
        if (!input.TryGetProperty("bindingOwners", out var owners) || owners.ValueKind != JsonValueKind.Array ||
            owners.GetArrayLength() != detailCount)
            return "缺少完整详情图归属，请重新核对定位";
        var positions = new Dictionary<string, (int Position, int Index)>(StringComparer.Ordinal);
        var position = 0;
        foreach (var owner in owners.EnumerateArray())
        {
            position++;
            if (owner.ValueKind == JsonValueKind.Null) continue;
            if (owner.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(owner.GetString()) ||
                !positions.TryAdd(owner.GetString()!, (position, positions.Count)))
                return "已绑定详情图的配置身份缺失或重复";
        }
        var values = group.GetProperty("values").EnumerateArray().ToArray();
        var rows = dom.GetProperty("rows").EnumerateArray().ToArray();
        if (string.IsNullOrWhiteSpace(group.GetProperty("name").GetString()) || !dom.GetProperty("visible").GetBoolean() ||
            values.Length == 0 || values.Length != positions.Count || rows.Length != values.Length || skus.Count != values.Length)
            return "实际商品规格数量与已绑定的详情配置图数量不一致，请核对";
        var names = new HashSet<string>(StringComparer.Ordinal);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        for (int i = 0; i < values.Length; i++)
        {
            var name = values[i].GetProperty("name").GetString() ?? "";
            var key = values[i].GetProperty("imgKey").GetString() ?? "";
            var id = values[i].GetProperty("id").GetString() ?? "";
            if (string.IsNullOrWhiteSpace(name) || !names.Add(name) || string.IsNullOrWhiteSpace(id) || !ids.Add(id) ||
                !values[i].GetProperty("hasImg").GetBoolean() || string.IsNullOrEmpty(key) ||
                !rows[i].GetProperty("visible").GetBoolean() || rows[i].GetProperty("name").GetString() != name ||
                rows[i].GetProperty("imgKey").GetString() != key)
                return $"第 {i + 1} 行规格值、顺序或图片不一致，已阻断";
        }
        // 只验证表单自身没有共用、缺项或歧义，不以业务 SKU 编号找配置。
        foreach (var sku in skus)
        {
            var related = sku.GetProperty("specDetailIds").EnumerateArray().Select(v => v.GetString() ?? "").ToArray();
            if (related.Length != 1 || !ids.Remove(related[0])) return "规格值存在共用、缺失或多组歧义，请核对";
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var op in operations)
        {
            var configId = op.GetProperty("configId").GetString() ?? "";
            if (!positions.TryGetValue(configId, out var slot) || !seen.Add(configId) ||
                !op.TryGetProperty("position", out var pos) || pos.GetInt32() != slot.Position ||
                !op.TryGetProperty("specIndex", out var index) || index.GetInt32() != slot.Index ||
                !op.TryGetProperty("specCount", out var count) || count.GetInt32() != values.Length)
                return "换图目标与整链已绑定详情图顺序不符";
        }
        return "";
    }
}
