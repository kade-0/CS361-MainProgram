using Godot;

namespace GodotShooter;
public partial class RemotePlayer : AnimatableBody3D
{
    public string MemberId = "";
    string displayName = "";
    Vector3 target;
    float targetYaw;
    bool placed;
    Label3D label = null!;

    // call before adding to the tree
    public void Setup(string memberId, string name)
    {
        MemberId = memberId;
        displayName = name;
    }

    public override void _Ready()
    {
        label = GetNode<Label3D>("Name");
        label.Text = displayName;
    }

    public void SetState(Vector3 position, float yaw, int health)
    {
        target = position;
        targetYaw = yaw;
        label.Text = $"{displayName} ({health})";
        if (placed) return;
        placed = true;
        Position = position;
        Visible = true;
    }

    public void SetConnected(bool connected)
    {
        label.Modulate = connected ? Colors.White : new Color(1, 1, 1, 0.4f);
    }

    public override void _PhysicsProcess(double delta)
    {
        if (!placed) return;
        var t = Mathf.Min(1f, (float)delta * 12f);
        Position = Position.Lerp(target, t);
        Rotation = new Vector3(0, Mathf.LerpAngle(Rotation.Y, targetYaw, t), 0);
    }
}
