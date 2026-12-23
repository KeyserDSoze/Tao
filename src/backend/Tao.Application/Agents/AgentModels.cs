using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>
/// Maps the tier an agent asks for to a model. This is the seam where routing by level or effort will plug in; today
/// every tier is served by the one model the operator configured.
/// </summary>
public interface IAgentModelResolver
{
    IChatModel Resolve(ModelTier tier);
}

public sealed class SingleModelResolver(IChatModel model) : IAgentModelResolver
{
    public IChatModel Resolve(ModelTier tier) => model;
}
