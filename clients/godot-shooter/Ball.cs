using Godot;

namespace GodotShooter;

public partial class Ball : RigidBody3D
{
    const float Speed = 30f;

    public string OwnerId = "";
    double life = 3;
    Color? color;

    // call before adding to the tree; color replaces the scene's default glow
    public void Launch(string ownerId, Vector3 origin, Vector3 direction, Color? tint = null)
    {
        OwnerId = ownerId;
        Position = origin;
        LinearVelocity = direction.Normalized() * Speed;
        color = tint;
    }

    public override void _Ready()
    {
        BodyEntered += OnBodyEntered;
        if (color is not Color c) return;
        var mesh = GetNode<MeshInstance3D>("Mesh");
        var material = (StandardMaterial3D)mesh.MaterialOverride.Duplicate();
        material.AlbedoColor = c;
        material.Emission = c;
        mesh.MaterialOverride = material;
    }

    public override void _PhysicsProcess(double delta)
    {
        life -= delta;
        if (life <= 0) QueueFree();
    }

    void OnBodyEntered(Node body)
    {
        if (body is Player player && player.MemberId != OwnerId) player.TakeHit(OwnerId);
        if (body is Player or RemotePlayer) QueueFree();
    }
}
