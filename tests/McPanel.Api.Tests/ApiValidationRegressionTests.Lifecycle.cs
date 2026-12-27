using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using McPanel.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    private async Task<HttpResponseMessage> SendKeyedRequestAsync(string path, Guid key)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1" + path);
        request.Headers.Add("X-XSRF-TOKEN", await GetAntiforgeryAsync());
        request.Headers.Add("Idempotency-Key", key.ToString());
        return await _client!.SendAsync(request);
    }

    [Fact]
    public async Task Manual_backup_retry_returns_the_original_job_after_a_crash_but_new_requests_are_blocked()
    {
        var path = $"/servers/{_serverId}/backups";
        var key = Guid.NewGuid();
        using var accepted = await SendKeyedRequestAsync(path, key);
        var job = (await accepted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await WaitForJobAsync(job);
        await WithStateDbAsync(async db => await db.Servers.Where(x => x.Id == _serverId)
            .ExecuteUpdateAsync(update => update.SetProperty(x => x.State, ServerState.Crashed)));

        using var retry = await SendKeyedRequestAsync(path, key);
        Assert.Equal(HttpStatusCode.Accepted, retry.StatusCode);
        Assert.Equal(job, (await retry.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        using var fresh = await SendKeyedRequestAsync(path, Guid.NewGuid());
        await AssertProblemAsync(fresh, HttpStatusCode.Conflict, "SERVER_BUSY");
        Assert.Equal(1, await CountJobsAsync());
    }

    [Fact]
    public async Task Stale_software_review_does_not_queue_a_change_or_consume_a_source()
    {
        var path = $"/api/v1/servers/{_serverId}/software";
        var installed = await _client!.GetFromJsonAsync<JsonElement>(path);
        var revision = installed.GetProperty("revision").GetString();
        Assert.False(string.IsNullOrWhiteSpace(revision));
        await WithStateDbAsync(async db =>
            await db.Servers.Where(s => s.Id == _serverId).ExecuteUpdateAsync(s => s.SetProperty(x => x.LaunchTarget, "custom.jar")));
        using var stale = await SendJsonAsync(HttpMethod.Post, path + "/change", JsonSerializer.Serialize(new
        {
            kind = "Paper",
            version = "1.21.7",
            javaRuntimeId = JavaId,
            clientRequestId = Guid.NewGuid().ToString(),
            revision
        }));
        await AssertProblemAsync(stale, HttpStatusCode.Conflict, "SOFTWARE_CHANGED");
        Assert.Equal(0, await CountJobsAsync());
    }

    [Fact]
    public async Task Software_receipt_checks_target_operation_and_inputs_before_reusing_a_consumed_upload()
    {
        using var upload = await UploadCustomJarAsync("original.jar", CreateExecutableJar());
        Assert.Equal(HttpStatusCode.OK, upload.StatusCode);
        var token = (await upload.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("token").GetString();
        var key = Guid.NewGuid();
        var original = new
        {
            kind = "CustomJar",
            version = "1.21.8",
            javaRuntimeId = JavaId,
            createBackup = false,
            customJarImportToken = token,
            clientRequestId = key.ToString()
        };
        var path = $"/api/v1/servers/{_serverId}/software/change";
        var receipt = await PostJobAndWaitAsync(path, JsonSerializer.Serialize(original));
        Assert.Equal("Completed", receipt.GetProperty("state").GetString());
        var repeated = await PostJobAndWaitAsync(path, JsonSerializer.Serialize(original with { clientRequestId = key.ToString("N") }));
        Assert.Equal(receipt.GetProperty("id").GetGuid(), repeated.GetProperty("id").GetGuid());

        var count = await CountJobsAsync();
        using var changed = await SendJsonAsync(HttpMethod.Post, path, JsonSerializer.Serialize(original with { createBackup = true }));
        await AssertProblemAsync(changed, HttpStatusCode.Conflict, "REQUEST_ID_CONFLICT");
        using var differentServer = await SendJsonAsync(HttpMethod.Post,
            $"/api/v1/servers/{Guid.NewGuid()}/software/change", JsonSerializer.Serialize(original));
        await AssertProblemAsync(differentServer, HttpStatusCode.Conflict, "REQUEST_ID_CONFLICT");
        using var differentAction = await SendKeyedRequestAsync($"/servers/{_serverId}/actions/start", key);
        await AssertProblemAsync(differentAction, HttpStatusCode.Conflict, "REQUEST_ID_REUSED");
        Assert.Equal(count, await CountJobsAsync());
    }

    [Fact]
    public async Task Lost_archive_responses_resolve_the_original_jobs_even_after_the_restore_has_finished()
    {
        var path = $"/servers/{_serverId}/backups";
        var captureKey = Guid.NewGuid();
        var restoreKey = Guid.NewGuid();
        using var capture = await SendKeyedRequestAsync(path, captureKey);
        Assert.Equal(HttpStatusCode.Accepted, capture.StatusCode);
        var captureId = (await capture.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await WaitForJobAsync(captureId);
        using var repeatedCapture = await SendKeyedRequestAsync(path, captureKey);
        Assert.Equal(captureId, (await repeatedCapture.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());

        var source = await WithStateDbAsync(db => db.Backups.SingleAsync(x => x.ServerId == _serverId));
        var restorePath = $"{path}/{source.Id}/restore";
        using var restore = await SendKeyedRequestAsync(restorePath, restoreKey);
        Assert.Equal(HttpStatusCode.Accepted, restore.StatusCode);
        var job = (await restore.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var completed = await WaitForJobAsync(job);
        Assert.Equal("Completed", completed.GetProperty("state").GetString());
        using var repeated = await SendKeyedRequestAsync(restorePath, restoreKey);
        Assert.Equal(job, (await repeated.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        var lookup = await _client!.GetFromJsonAsync<JsonElement>($"/api/v1/jobs/request/{restoreKey}");
        Assert.Equal(source.Id, lookup.GetProperty("restoreBackupId").GetGuid());
        var safety = await WithStateDbAsync(db => db.Backups.SingleAsync(x => x.ServerId == _serverId && x.Id != source.Id));
        using var different = await SendKeyedRequestAsync($"{path}/{safety.Id}/restore", restoreKey);
        await AssertProblemAsync(different, HttpStatusCode.Conflict, "REQUEST_ID_REUSED");
        Assert.Equal(1, await WithStateDbAsync(db => db.Jobs.CountAsync(j => j.ServerId == _serverId && j.Type == "Restore")));
    }

    [Fact]
    public async Task Lifecycle_receipt_survives_completion_and_cannot_be_used_for_another_action()
    {
        var key = Guid.NewGuid();
        Task<HttpResponseMessage> Submit(string action) => SendKeyedRequestAsync($"/servers/{_serverId}/actions/{action}", key);

        using var first = await Submit("stop");
        Assert.Equal(HttpStatusCode.Accepted, first.StatusCode);
        var job = (await first.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await WaitForJobAsync(job);
        using var repeated = await Submit("stop");
        Assert.Equal(job, (await repeated.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        var lookup = await _client!.GetFromJsonAsync<JsonElement>($"/api/v1/jobs/request/{key}");
        Assert.Equal(job, lookup.GetProperty("id").GetGuid());
        Assert.Equal(_serverId, lookup.GetProperty("serverId").GetGuid());
        using var different = await Submit("restart");
        await AssertProblemAsync(different, HttpStatusCode.Conflict, "REQUEST_ID_REUSED");
        Assert.Equal(1, await WithStateDbAsync(db => db.Jobs.CountAsync(j => j.ClientRequestId == key.ToString("N"))));
    }
}
