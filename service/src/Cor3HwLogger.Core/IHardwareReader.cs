namespace Cor3HwLogger.Core;

public interface IHardwareReader : IDisposable
{
    void Open();
    IReadOnlyList<SensorReading> ReadAll();
    void Reenumerate();
    DriverStatusInfo GetDriverStatus();
}
