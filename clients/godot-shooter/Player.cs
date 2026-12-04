using System;
using Godot;

namespace GodotShooter;

public partial class Player : CharacterBody3D
{
    public const int MaxHealth = 100;
    const int HitDamage = 25;
    const float MoveSpeed = 6f;
    const float JumpVelocity = 5f;
    const float MouseSensitivity = 0.003f;
    const double FireDelay = 0.25;

    public string MemberId = "local";
    public int Health = MaxHealth;
    public bool InputEnabled;

    // origin and direction of a new shot
    public event Action<Vector3, Vector3>? Shot;
    // member id of whoever landed the last hit
    public event Action<string>? Died;

    Node3D head = null!;
    Camera3D camera = null!;
    double cooldown;

    public float Yaw => Rotation.Y;

    public override void _Ready()
    {
        head = GetNode<Node3D>("Head");
        camera = GetNode<Camera3D>("Head/Camera3D");
        Respawn();
    }

    public override void _UnhandledInput(InputEvent e)
    {
        if (!InputEnabled) return;
        if (e is InputEventMouseMotion motion && Input.MouseMode == Input.MouseModeEnum.Captured)
        {
            RotateY(-motion.Relative.X * MouseSensitivity);
            var pitch = Mathf.Clamp(head.Rotation.X - motion.Relative.Y * MouseSensitivity, -1.5f, 1.5f);
            head.Rotation = new Vector3(pitch, 0, 0);
        }
        if (e is InputEventMouseButton button && button.Pressed && button.ButtonIndex == MouseButton.Left)
        {
            if (Input.MouseMode != Input.MouseModeEnum.Captured) Input.MouseMode = Input.MouseModeEnum.Captured;
            else TryShoot();
        }
        if (e.IsActionPressed("ui_cancel")) Input.MouseMode = Input.MouseModeEnum.Visible;
    }

    public override void _PhysicsProcess(double delta)
    {
        cooldown -= delta;
        var velocity = Velocity;
        if (!IsOnFloor()) velocity += GetGravity() * (float)delta;
        var input = InputEnabled ? Input.GetVector("move_left", "move_right", "move_forward", "move_back") : Vector2.Zero;
        if (InputEnabled && Input.IsActionJustPressed("jump") && IsOnFloor()) velocity.Y = JumpVelocity;
        var direction = (Transform.Basis * new Vector3(input.X, 0, input.Y)).Normalized();
        velocity.X = direction.X * MoveSpeed;
        velocity.Z = direction.Z * MoveSpeed;
        Velocity = velocity;
        MoveAndSlide();
        if (GlobalPosition.Y < -20) Respawn();
    }

    void TryShoot()
    {
        if (cooldown > 0) return;
        cooldown = FireDelay;
        var forward = -camera.GlobalTransform.Basis.Z;
        Shot?.Invoke(camera.GlobalPosition + forward * 0.8f, forward);
    }

    public void TakeHit(string by)
    {
        Health -= HitDamage;
        if (Health > 0) return;
        Died?.Invoke(by);
        Respawn();
    }

    public void Respawn()
    {
        Health = MaxHealth;
        Velocity = Vector3.Zero;
        Position = new Vector3((float)GD.RandRange(-15, 15), 1, (float)GD.RandRange(-15, 15));
    }
}
