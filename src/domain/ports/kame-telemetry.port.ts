export interface GPSCoordinates {
  latitude: number;
  longitude: number;
  altitude?: number;
  speed?: number; // m/s
  heading?: number; // degrees
  timestamp: string;
}

export interface InertialData {
  accelX: number;
  accelY: number;
  accelZ: number;
  gyroX: number;
  gyroY: number;
  gyroZ: number;
  timestamp: string;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface PerimetralAlert {
  sensorId: string;
  distanceCm: number;
  severity: AlertSeverity;
  description: string;
  timestamp: string;
}

export interface IKameTelemetryPort {
  /**
   * Registers a telemetry packet from the tactical vehicle sensors.
   * Ensures offline persistence and atomic log generation.
   */
  recordTelemetry(gps: GPSCoordinates, inertial: InertialData): Promise<void>;

  /**
   * Triggers a perimetral sensor hazard warning.
   * Broadcasts to zero-trust networks if available, otherwise caches locally.
   */
  emitPerimetralAlert(alert: PerimetralAlert): Promise<void>;

  /**
   * Registers a callback listener for critical tactical perimetral hazard alerts.
   */
  subscribeToAlerts(callback: (alert: PerimetralAlert) => void): void;
}
