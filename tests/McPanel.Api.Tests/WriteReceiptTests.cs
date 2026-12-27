using McPanel.Api.Infrastructure;
using McPanel.Api.Services;

namespace McPanel.Api.Tests;

public sealed class WriteReceiptTests
{
    [Fact]
    public void Receipts_are_scoped_short_lived_and_never_authorize_replay()
    {
        var clock = new ManualClock();
        var receipts = new WriteReceipts(clock);
        var id = Guid.NewGuid();
        receipts.Begin(id, "one");
        Assert.Null(receipts.Read(id, "one"));
        Assert.Throws<PanelException>(() => receipts.Begin(id, "one"));
        receipts.Complete(id, "other", 204);
        Assert.Null(receipts.Read(id, "one"));
        receipts.Complete(id, "one", 204);
        Assert.Equal(204, receipts.Read(id, "one"));
        Assert.Null(receipts.Read(id, "other"));
        clock.Now = clock.Now.AddMinutes(30);
        Assert.Null(receipts.Read(id, "one"));
    }
}
