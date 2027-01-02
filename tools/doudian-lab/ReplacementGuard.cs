using System;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DoudianLab;

// 只处理已通过受限暂存和 SHA-256 校验的上传字节。MD5 仅供单槽素材判等。
internal static class ReplacementGuard
{
    // 仅核对数量与可见性，日志不包含规格名称、商品素材或配置身份。
    internal sealed record SpecCounts(int Expected, int Groups, int Values, int Skus, int Rows, int VisibleRows, bool Visible)
    {
        internal bool Complete => Groups == 1 && Expected > 0 && Values == Expected && Skus == Expected && Rows == Expected && VisibleRows == Rows && Visible;
        internal bool Excess => Groups > 1 || Values > Expected || Skus > Expected || Rows > Expected;
        internal string Describe() => $"绑定预期 {Expected}，规格组 {Groups}，规格值 {Values}，SKU {Skus}，页面行 {Rows}，可见行 {VisibleRows}，容器{(Visible ? "可见" : "不可见或不唯一")}";
    }

    // 只缩短持续超量的拒绝路径。缺行、未显、跳帧或内容变化都不能沿用旧计时。
    internal sealed class ExcessWindow
    {
        string? previous;
        long since, last;
        int samples;
        internal void Reset() => previous = null;
        internal bool Stable(string digest, long now)
        {
            if (digest != previous || now - last > 650)
            {
                since = now;
                samples = 0;
                previous = digest;
            }
            last = now;
            samples++;
            return samples >= 4 && now - since >= 1500;
        }
    }

    internal static SpecCounts ReadSpecCounts(JsonElement probe, int expected)
    {
        // 与 SpecImageOrder 调用前完全一致，排除平台占位的默认规格组。
        var groups = probe.GetProperty("formSpecGroups").EnumerateArray()
            .Where(g => !g.GetProperty("isDefault").GetBoolean() && g.GetProperty("name").GetString() != "默认").ToArray();
        var skuCount = probe.GetProperty("formSkus").GetArrayLength();
        if (groups.Length != 1)
            return new(expected, groups.Length, groups.Sum(g => g.GetProperty("values").GetArrayLength()), skuCount, 0, 0, false);
        var group = groups[0];
        var name = group.GetProperty("name").GetString();
        var matching = probe.GetProperty("domSpecGroups").EnumerateArray()
            .Where(g => g.GetProperty("domId").GetString() == "skuValue-" + name).ToArray();
        var unique = matching.Length == 1;
        return new(expected, 1, group.GetProperty("values").GetArrayLength(), skuCount,
            unique ? matching[0].GetProperty("rows").GetArrayLength() : 0,
            // 原序列仍用于严校，绝不移除隐藏行后按新的下标换图。
            unique ? matching[0].GetProperty("rows").EnumerateArray().Count(r => r.GetProperty("visible").GetBoolean()) : 0,
            unique && !string.IsNullOrWhiteSpace(name) && matching[0].GetProperty("visible").GetBoolean());
    }

    internal static bool Same(string oldKey, string base64)
    {
        var match = Regex.Match(oldKey,
            @"\Ahttps://(?:[a-z0-9-]+\.)*ecombdimg\.com/(?:obj/)?ecom-shop-material/(?:png|jpg|jpeg|webp)_m_([0-9a-f]{32})_sx_([1-9][0-9]{0,6})_www[1-9][0-9]*-[1-9][0-9]*\z",
            RegexOptions.CultureInvariant);
        if (!match.Success) return false;
        var bytes = Convert.FromBase64String(base64);
        return bytes.Length == int.Parse(match.Groups[2].Value) &&
            Convert.ToHexStringLower(MD5.HashData(bytes)) == match.Groups[1].Value;
    }

    // 只有同次编辑中普通视图迟挂载，且所有计划详情操作均已判同，才采用初检原始序列。
    internal static string[] LateBaseline(JsonElement initial, JsonElement final, int planned, int same, int uploaded)
    {
        if (planned != same || uploaded != 0 || initial.GetProperty("hasNormalView").GetBoolean() ||
            !final.GetProperty("hasNormalView").GetBoolean() ||
            initial.GetProperty("detailSourceConflict").GetBoolean() || final.GetProperty("detailSourceConflict").GetBoolean() ||
            initial.GetProperty("hasComplexTag").GetBoolean() || !initial.GetProperty("liveDescEqualsOrigin").GetBoolean())
            return [];
        foreach (var field in new[] { "shop", "routeId", "originProductId", "editorSession" })
            if (!initial.TryGetProperty(field, out var a) || !final.TryGetProperty(field, out var b) ||
                string.IsNullOrEmpty(a.GetString()) || a.GetString() != b.GetString()) return [];
        if (!initial.TryGetProperty("originDescKeys", out var keys) || keys.ValueKind != JsonValueKind.Array ||
            !final.TryGetProperty("originDescKeys", out var check) || !JsonElement.DeepEquals(keys, check)) return [];
        var result = keys.EnumerateArray().Select(x => x.GetString() ?? "").ToArray();
        // 迟挂载没有任何详情写入，原序列须与实时表单完全一致，后续再核对 DOM 和实例 ID。
        if (!final.TryGetProperty("liveDetailFormKeys", out var live) || !JsonElement.DeepEquals(keys, live)) return [];
        return result.All(k => Uri.TryCreate(k, UriKind.Absolute, out var u) && u.Scheme == "https") ? result : [];
    }

    // 每项必须有且仅有一种结果，空计划由入口单独拦截。
    internal static bool Complete(int planned, int same, int uploaded) =>
        planned == same + uploaded && planned >= 0 && same >= 0 && uploaded >= 0;

    // 未上传（含同图）必须不变，实传必须变为回执指定的新图。
    internal static bool Matches(string before, string after, string? uploadedKey) =>
        uploadedKey == null ? before == after :
        !string.IsNullOrEmpty(uploadedKey) && after == uploadedKey && after != before;

    // 换图期间页面「上市时间」字段不得被换图脚本意外改动（允许换图前本就为空或旧值）。
    internal static bool SpuUnchanged(string? beforeSpu, string? afterSpu) =>
        string.Equals(beforeSpu ?? "", afterSpu ?? "", StringComparison.Ordinal);

    // 底部商品详情区懒加载宽限上限（远低于 25–28s 总超时，超时后正常收敛交由既有硬预检 fail-closed 拦截）。
    internal const int DetailLazyLoadGraceMs = 7000;

    // 判断编辑器已就绪后，是否仍处于底部「商品详情」区尚未完成懒加载的过渡态（纯只读判定，0 写入）。
    internal static bool NeedsDetailLazyLoadWait(JsonElement root, string stage)
    {
        if (string.Equals(stage, "editing", StringComparison.OrdinalIgnoreCase)) return false;

        var hasNormalView = root.TryGetProperty("hasNormalView", out var hnv) && hnv.ValueKind == JsonValueKind.True;
        var hasMultiNormalViews = root.TryGetProperty("hasMultiNormalViews", out var hmn) && hmn.ValueKind == JsonValueKind.True;
        var hasAdvancedView = root.TryGetProperty("hasAdvancedView", out var hav) && hav.ValueKind == JsonValueKind.True;
        var detailDisabled = root.TryGetProperty("detailDisabled", out var dd) && dd.ValueKind == JsonValueKind.True;
        // 已明确检测到高级装修画布、多普通视图歧义或详情禁用时，无需等待宽限，立即按原 fail-closed 逻辑快速拦截。
        if (hasAdvancedView || hasMultiNormalViews || detailDisabled) return false;

        var originCount = root.TryGetProperty("originDescKeys", out var odk) && odk.ValueKind == JsonValueKind.Array
            ? odk.GetArrayLength() : 0;
        var liveCount = root.TryGetProperty("liveDescKeys", out var ldk) && ldk.ValueKind == JsonValueKind.Array
            ? ldk.GetArrayLength() : 0;
        var expectedCount = string.Equals(stage, "post-submit", StringComparison.OrdinalIgnoreCase) && liveCount > 0
            ? liveCount
            : originCount;
        if (expectedCount <= 0) return false;

        if (!hasNormalView) return true;
        var detailItemCount = root.TryGetProperty("detailItems", out var di) && di.ValueKind == JsonValueKind.Array
            ? di.GetArrayLength() : 0;
        if (detailItemCount == 0) return true;

        if (string.Equals(stage, "initial", StringComparison.OrdinalIgnoreCase))
        {
            var hasFileInput = root.TryGetProperty("hasDetailFileInput", out var hfi) && hfi.ValueKind == JsonValueKind.True;
            var fileDisabled = root.TryGetProperty("detailFileDisabled", out var dfd) && dfd.ValueKind == JsonValueKind.True;
            if (!hasFileInput && !fileDisabled) return true;
        }
        return false;
    }

    internal static bool ShouldContinueDetailLazyLoadWait(
        JsonElement root,
        string stage,
        double elapsedReadyMs,
        int graceMs = DetailLazyLoadGraceMs) =>
        NeedsDetailLazyLoadWait(root, stage) && elapsedReadyMs < graceMs;
}
